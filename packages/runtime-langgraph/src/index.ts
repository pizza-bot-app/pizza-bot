/** DeepAgents/LangGraph runtime implementation. */
import {
  createDeepAgent,
  createFilesystemMiddleware,
  registerHarnessProfile,
  type SubAgent,
} from "deepagents";
import {
  collectSkillFiles,
  normalizeSkillFile,
  resolveToolReferences,
  splitSkillMd,
  SKILL_MD,
  type RuntimeDeps,
  type AgentHandle,
  type RunInput,
  type RunOptions,
  type ThreadState,
  type ThreadCheckpoint,
  type ThreadTask,
  type StateHistoryOptions,
  type Checkpoint,
  type SkillCatalog,
  type SkillCatalogEntry,
  type Logger,
  type ToolCatalog,
  type HitlDecision,
  type SkillInterruptConfig,
  type SkillInterruptOn,
  BUILTIN_EVAL_TOOL_REF,
  DEFAULT_SETTINGS,
} from "@pizza-bot/core";
import type { ThreadStateValues } from "@pizza-bot/core";
import type { ProtocolEvent, StateSnapshot } from "@langchain/langgraph";
import {
  anthropicPromptCachingMiddleware,
  bedrockPromptCachingMiddleware,
  modelCallLimitMiddleware,
  toolCallLimitMiddleware,
} from "langchain";
import { buildBackend } from "./backend.js";
import { toolErrorRecoveryMiddleware } from "./tool-error-middleware.js";
import { outputTruncationMiddleware, blankTurnMiddleware } from "./output-truncation-middleware.js";
import { subagentFinalizationMiddleware } from "./subagent-finalization-middleware.js";
import { structuredResponseMiddleware } from "./structured-response-middleware.js";
import { attachmentInlineMiddleware } from "./attachment-inline-middleware.js";
import { currentDateTimeMiddleware } from "./current-date-time-middleware.js";
import { localFolderContextMiddleware } from "./local-folder-context-middleware.js";
import { createWorkerCodeInterpreterMiddleware } from "./code-interpreter-middleware.js";
import { taskDispatchMiddleware } from "./task-dispatch-middleware.js";
import {
  streamProtocolEvents,
  toLangGraphInput,
  withoutResentTurn,
  type ProtocolCapableGraph,
} from "./stream-protocol.js";

// The built-in Codex profile otherwise restores the opt-in planning middleware.
registerHarnessProfile("openai", { excludedMiddleware: ["todoListMiddleware"] });

export const AGENT_RUN_LIMITS = {
  orchestrator: {
    modelCalls: 40,
    toolCalls: DEFAULT_SETTINGS.maxToolCalls,
  },
  subagent: {
    modelCalls: 40,
    toolCalls: DEFAULT_SETTINGS.maxSubagentToolCalls,
  },
} as const;

interface RunLimits {
  modelCalls: number;
  toolCalls: number;
}

interface RunLimitMiddlewareOptions {
  runLimit: number;
  exitBehavior: "continue" | "end";
}

function runLimitMiddleware(limits: RunLimits): unknown[] {
  // LangChain's Zod interop type collapses these options under TypeScript 5.
  const createModelCallLimit = modelCallLimitMiddleware as unknown as (
    options: RunLimitMiddlewareOptions,
  ) => unknown;
  const createToolCallLimit = toolCallLimitMiddleware as unknown as (
    options: RunLimitMiddlewareOptions,
  ) => unknown;
  const middleware: unknown[] = [
    createModelCallLimit({
      runLimit: limits.modelCalls,
      exitBehavior: "end",
    }),
  ];
  if (limits.toolCalls !== -1) {
    // The limiter clears its per-run counter only once the graph completes, so blocking
    // the excess in place is what keeps each turn's budget its own; a model that keeps
    // requesting blocked tools stays bounded by the model-call ceiling.
    middleware.push(createToolCallLimit({
      runLimit: limits.toolCalls,
      exitBehavior: "continue",
    }));
  }
  return middleware;
}

/** What `true` grants in the upstream HITL middleware. */
const DEFAULT_HITL_DECISIONS: readonly HitlDecision[] = ["approve", "edit", "reject", "respond"];

/** The decisions both configs allow; never empty, so an overlap can't silently stop asking. */
function narrowInterruptConfig(
  a: SkillInterruptConfig,
  b: SkillInterruptConfig,
): SkillInterruptConfig {
  if (a === false) return b;
  if (b === false) return a;
  if (a === true && b === true) return true;
  const decisions = (c: true | { allowedDecisions: HitlDecision[] }) =>
    c === true ? DEFAULT_HITL_DECISIONS : c.allowedDecisions;
  const shared = decisions(a).filter((d) => decisions(b).includes(d));
  return { allowedDecisions: shared.length > 0 ? shared : ["approve", "reject"] };
}

/**
 * MCP tools are bound under their server-prefixed executable name
 * (`<server>__<tool>`), but the HITL middleware matches `interruptOn` keys
 * against that live tool name. Expand wildcard refs and requalify every concrete
 * tool so approval policy follows the same resolution rules as tool grants. A tool
 * asks first if any ref covering it does; `false` never cancels another ref's ask.
 */
function qualifyInterruptOn(
  interruptOn: SkillInterruptOn | undefined,
  catalog: ToolCatalog | undefined,
  who: string,
  logger?: Logger,
): SkillInterruptOn | undefined {
  if (!interruptOn) return interruptOn;
  const out: SkillInterruptOn = {};
  for (const [ref, config] of Object.entries(interruptOn)) {
    if (config === false) continue;
    if (!ref.startsWith("mcp:")) {
      logger?.warn(`${who}: interruptOn ref "${ref}" is not an MCP tool — skipping`);
      continue;
    }
    const { expanded, emptyWildcards, invalid } = resolveToolReferences(
      [ref],
      catalog ?? {},
    );
    for (const wildcard of emptyWildcards) {
      logger?.warn(`${who}: interruptOn wildcard "${wildcard}" matched no connected tool — skipping`);
    }
    for (const badRef of invalid) {
      logger?.warn(`${who}: invalid interruptOn tool ref "${badRef}" — skipping`);
    }
    for (const concreteRef of expanded) {
      const name = executableToolName(concreteRef);
      const previous = out[name];
      out[name] = previous === undefined ? config : narrowInterruptConfig(previous, config);
    }
  }
  return out;
}

function executableToolName(ref: string): string {
  const [, server, tool] = ref.split(":");
  return `${server}__${tool}`;
}

function hasEvalTool(refs: readonly string[]): boolean {
  return refs.includes(BUILTIN_EVAL_TOOL_REF);
}

function mcpToolRefs(refs: readonly string[]): string[] {
  return refs.filter((ref) => ref !== BUILTIN_EVAL_TOOL_REF);
}

/**
 * The filesystem tools bridged into the sandbox as the `tools.*` namespace. The
 * mutating two are bridged unconditionally: the backend re-reads each grant's
 * `readOnly` flag per call, so a withheld tool would duplicate a gate that is
 * already live while the bridge is fixed at build time.
 */
const EVAL_PTC_TOOLS = [
  "ls",
  "read_file",
  "glob",
  "grep",
  "write_file",
  "edit_file",
] as const;

export function codeInterpreterOptions(hasSubagents: boolean) {
  return {
    // Only MCP tools are withheld: reaching them from code would bypass the HITL
    // approval a skill declares through `interruptOn`.
    ptc: [...EVAL_PTC_TOOLS] as string[],
    // Deliberately above the upstream default: the sandbox exists so bulk data
    // stays inside it and only a distillate returns through this string.
    maxResultChars: 8_000,
    // Charged only for guest execution — awaited reads and subagent dispatch are
    // free — and a long budget is safe because guest code runs on a worker thread.
    executionTimeoutMs: 120_000,
    subagents: hasSubagents,
    // Matches upstream's default cap on concurrent `task()` calls per REPL.
    maxSubagentConcurrency: 32,
  } as const;
}

async function codeInterpreterMiddleware(
  hasSubagents: boolean,
  approvalGatedSubagents: readonly string[] = [],
): Promise<unknown> {
  try {
    return await createWorkerCodeInterpreterMiddleware({
      ...codeInterpreterOptions(hasSubagents),
      approvalGatedSubagents,
    });
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new Error(
      `An agent declares "${BUILTIN_EVAL_TOOL_REF}" but @langchain/quickjs is not installed. ` +
        "Install the optional dependency to enable sandboxed evaluation.",
      { cause: error },
    );
  }
}

/** Resolve concrete and wildcard refs, rejecting any incomplete tool grant. */
function resolveToolRefs(
  refs: readonly string[],
  deps: RuntimeDeps,
  who: string,
): unknown[] {
  const { expanded, emptyWildcards, invalid } = resolveToolReferences(refs, deps.catalog ?? {});
  if (emptyWildcards.length > 0) {
    throw new Error(`${who}: wildcard "${emptyWildcards[0]}" matched no connected tool`);
  }
  if (invalid.length > 0) {
    throw new Error(`${who}: invalid tool ref "${invalid[0]}"`);
  }
  const resolved: unknown[] = [];
  for (const ref of expanded) {
    const instance = deps.tools?.[ref];
    if (instance) resolved.push(instance);
    else throw new Error(`${who}: tool ref "${ref}" resolved to no loaded tool`);
  }
  return resolved;
}

/**
 * Derive one isolated subagent from each skill. The skill catalog is the only
 * source of subagent identity, instructions, tools, and HITL policy.
 */
export async function resolveSkillSubagents(
  skills: SkillCatalog | undefined,
  deps: RuntimeDeps,
): Promise<readonly SubAgent[] | undefined> {
  if (!skills?.size) return undefined;
  const logger = deps.logger;
  const limits = {
    ...AGENT_RUN_LIMITS.subagent,
    toolCalls: deps.maxSubagentToolCalls ?? AGENT_RUN_LIMITS.subagent.toolCalls,
  };
  const entries = [...skills.values()];
  const resolved = await Promise.all(entries.map(async (entry) => {
    try {
      const middleware: unknown[] = [
        ...runLimitMiddleware(limits),
        subagentFinalizationMiddleware(AGENT_RUN_LIMITS.subagent.modelCalls),
        structuredResponseMiddleware(),
        toolErrorRecoveryMiddleware(),
        outputTruncationMiddleware(),
        currentDateTimeMiddleware(),
      ];
      if (deps.localFolders) {
        middleware.push(localFolderContextMiddleware(deps.localFolders));
      }
      if (hasEvalTool(entry.declaredTools)) {
        middleware.push(await codeInterpreterMiddleware(false));
      }
      const tools = resolveToolRefs(
        mcpToolRefs(entry.declaredTools),
        deps,
        `skill "${entry.id}"`,
      );
      const interruptOn = qualifyInterruptOn(
        entry.interruptOn,
        deps.catalog,
        `skill "${entry.id}"`,
        logger,
      );
      return {
        name: entry.id,
        description: entry.description,
        systemPrompt: skillBody(entry) || entry.description,
        tools,
        middleware,
        ...(interruptOn && Object.keys(interruptOn).length > 0 ? { interruptOn } : {}),
      } as unknown as SubAgent;
    } catch (err) {
      logger?.warn(
        `[skills] subagent "${entry.id}" disabled: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }));
  const usable = resolved.filter((sa): sa is SubAgent => sa !== null);
  return usable.length ? usable : undefined;
}

function skillBody(entry: SkillCatalogEntry): string {
  const skillMd = entry.files.find((file) => file.path.endsWith(`/${SKILL_MD}`));
  if (!skillMd) return "";
  const content = normalizeSkillFile(skillMd).content;
  return typeof content === "string" ? splitSkillMd(content).body.trim() : "";
}

export interface StateFile {
  content: string | Uint8Array;
  mimeType: string;
  created_at: string;
  modified_at: string;
}

/**
 * Materialize equipped skill files in shared run state for explicit reference reads.
 */
export function buildSkillSeed(deps: RuntimeDeps): Record<string, StateFile> {
  const contentByPath = collectSkillFiles(
    deps.skills ? [...deps.skills.keys()] : [],
    deps.skills,
  );
  const now = new Date().toISOString();
  const seed: Record<string, StateFile> = {};
  for (const [path, { content, mimeType }] of Object.entries(contentByPath)) {
    seed[path] = { content, mimeType, created_at: now, modified_at: now };
  }
  return seed;
}

/** Seed message turns only; resume commands use skills already in persisted state. */
export function withSkillSeed(
  input: { messages: unknown[] } | object,
  seed: Record<string, StateFile> | undefined,
): { messages: unknown[]; files?: Record<string, StateFile> } | object {
  if (!seed || !("messages" in input)) return input;
  return { ...input, files: seed };
}

interface AssembledAgent {
  compiled: unknown;
  skillSeed?: Record<string, StateFile>;
}

type CachingOptions = Parameters<typeof bedrockPromptCachingMiddleware>[0];

/**
 * DeepAgents adds prompt caching only to the agents it builds, never to these
 * subagents. Upstream's Bedrock gate skips Amazon Ergo, which Bedrock caches
 * implicitly; Converse rejects an Ergo cache point after tools or a tool result.
 */
function subagentPromptCaching(): NonNullable<SubAgent["middleware"]> {
  // The published option types infer through a zod/v3 schema and resolve to `undefined`.
  return [
    anthropicPromptCachingMiddleware({
      unsupportedModelBehavior: "ignore",
      minMessagesToCache: 1,
    } as unknown as CachingOptions),
    bedrockPromptCachingMiddleware({ unsupportedModelBehavior: "ignore" } as unknown as CachingOptions),
  ];
}

async function assemblePizzaBot(systemPrompt: string, deps: RuntimeDeps): Promise<AssembledAgent> {
  // DeepAgents builds one backend shared by the orchestrator and subagents.
  const backend = buildBackend({
    ...(deps.memoriesDir ? { memoriesDir: deps.memoriesDir } : {}),
    ...(deps.memoryEnabled ? { memoryEnabled: deps.memoryEnabled } : {}),
    ...(deps.localFolders ? { localFolders: deps.localFolders } : {}),
  });

  const middleware: unknown[] = [
    // Subagents get outputTruncationMiddleware's notice instead; this one retries
    // cut-off tool calls and flags the turn for the human. It comes first because
    // afterModel hooks run in reverse and a jump skips the rest, so the model-call
    // counter must already have run when it retries.
    blankTurnMiddleware(),
    ...runLimitMiddleware({
      ...AGENT_RUN_LIMITS.orchestrator,
      toolCalls: deps.maxToolCalls ?? AGENT_RUN_LIMITS.orchestrator.toolCalls,
    }),
    toolErrorRecoveryMiddleware(),
    currentDateTimeMiddleware(),
  ];
  if (deps.localFolders) {
    middleware.push(localFolderContextMiddleware(deps.localFolders));
  }
  // Keep attachment bytes out of checkpoints and inline them only for model calls.
  if (deps.attachmentResolver) {
    middleware.push(attachmentInlineMiddleware(deps.attachmentResolver));
  }

  const model = deps.model;
  const resolvedSubagents = await resolveSkillSubagents(deps.skills, deps);
  // Declarative, not compiled: DeepAgents rebuilds a declarative spec per call to
  // apply an eval task()'s responseSchema, and rejects one for a compiled subagent.
  const subagents = resolvedSubagents?.map((subagent): SubAgent => {
    if (!model) {
      throw new Error("Pizza Bot requires a resolved model before building subagents.");
    }
    return {
      ...subagent,
      model,
      tools: subagent.tools ?? [],
      middleware: [
        createFilesystemMiddleware({ backend }),
        ...(subagent.middleware ?? []),
        ...subagentPromptCaching(),
      ],
    };
  });

  // The roster goes to this middleware alone, never to createDeepAgent: it replaces
  // DeepAgents' own by name, so a roster given there would only gain upstream's
  // default subagent middleware and be compiled for nothing.
  middleware.push(taskDispatchMiddleware({
    ...(model ? { model } : {}),
    subagents: subagents ?? [],
  }));
  // The sandbox's task() global only has somewhere to dispatch when subagents exist.
  middleware.push(await codeInterpreterMiddleware(
    Boolean(subagents?.length),
    (subagents ?? []).filter((subagent) => subagent.interruptOn).map((subagent) => subagent.name),
  ));

  const params: Record<string, unknown> = {
    systemPrompt,
    backend,
    middleware,
  };
  if (model) params.model = model;
  if (deps.checkpointer) params.checkpointer = deps.checkpointer;
  if (deps.store) params.store = deps.store;

  // Subagents receive their SKILL.md body as their system prompt; the seed retains
  // sibling files without coaching the root to read skill instructions.
  const skillSeed = buildSkillSeed(deps);
  const hasSeed = Object.keys(skillSeed).length > 0;

  const compiled = await createDeepAgent(params as never);
  return { compiled, ...(hasSeed ? { skillSeed } : {}) };
}

interface CompiledGraph extends ProtocolCapableGraph {
  stream(
    input: unknown,
    config: Record<string, unknown>,
  ): Promise<AsyncIterable<unknown>>;
  getState(config: Record<string, unknown>): Promise<StateSnapshot>;
  getStateHistory(
    config: Record<string, unknown>,
    options?: { limit?: number; before?: { configurable?: { checkpoint_id?: string } } },
  ): AsyncIterable<StateSnapshot>;
  updateState(
    config: Record<string, unknown>,
    values: unknown,
    asNode?: string,
  ): Promise<{ configurable?: { checkpoint_id?: string } }>;
}

type RuntimeTask = StateSnapshot["tasks"][number];

/**
 * Detect HITL from checkpoint task interrupts. `next` also covers non-HITL
 * pauses, while task interrupts remain authoritative across reloads.
 */
function snapshotAwaitingInput(snap: {
  tasks?: ReadonlyArray<{ interrupts?: ReadonlyArray<unknown> }>;
}): boolean {
  return (snap.tasks ?? []).some((t) => (t.interrupts?.length ?? 0) > 0);
}

/** Preserve durable HITL payloads so the SDK can rebuild approval state. */
function snapshotInterrupts(snap: {
  tasks?: ReadonlyArray<{ interrupts?: ReadonlyArray<{ id?: unknown; value?: unknown }> }>;
}): Array<{ id: string; value: unknown }> {
  const out: Array<{ id: string; value: unknown }> = [];
  for (const task of snap.tasks ?? []) {
    for (const it of task.interrupts ?? []) {
      if (typeof it?.id === "string") out.push({ id: it.id, value: it.value });
    }
  }
  return out;
}

function checkpointFromConfig(config: unknown): ThreadCheckpoint | undefined {
  if (config == null || typeof config !== "object") return undefined;
  const configurable = (config as {
    configurable?: {
      thread_id?: unknown;
      checkpoint_id?: unknown;
      checkpoint_ns?: unknown;
      checkpoint_map?: unknown;
    };
  }).configurable;
  if (configurable == null || typeof configurable !== "object") return undefined;
  const threadId = configurable.thread_id;
  if (typeof threadId !== "string") return undefined;
  const checkpointId = configurable.checkpoint_id;
  const checkpointNs = configurable.checkpoint_ns;
  const checkpointMap = configurable.checkpoint_map;
  return {
    threadId,
    checkpointNs: typeof checkpointNs === "string" ? checkpointNs : "",
    ...(typeof checkpointId === "string" ? { checkpointId } : {}),
    ...(checkpointMap != null && typeof checkpointMap === "object"
      ? { checkpointMap: checkpointMap as Record<string, unknown> }
      : {}),
  };
}

function taskCheckpoint(state: unknown): ThreadCheckpoint | undefined {
  if (state == null || typeof state !== "object") return undefined;
  const nestedConfig = (state as { config?: unknown }).config;
  return checkpointFromConfig(nestedConfig ?? state);
}

function snapshotTasks(snap: { tasks?: ReadonlyArray<RuntimeTask> }): ThreadTask[] {
  return (snap.tasks ?? []).map((task) => {
    const checkpoint = taskCheckpoint(task.state);
    return {
      id: task.id,
      name: task.name,
      ...(task.path ? { path: [...task.path] } : {}),
      ...(task.result !== undefined ? { result: task.result } : {}),
      ...(task.error !== undefined ? { error: task.error } : {}),
      interrupts: (task.interrupts ?? []).flatMap((interrupt) =>
        typeof interrupt.id === "string"
          ? [{ id: interrupt.id, value: interrupt.value }]
          : [],
      ),
      ...(checkpoint ? { checkpoint } : {}),
    };
  });
}

class LangGraphAgent implements AgentHandle {
  constructor(
    private readonly compiled: CompiledGraph,
    private readonly skillSeed?: Record<string, StateFile>,
  ) {}

  /** Stream native protocol frames, seeding skills only on message turns. */
  async *streamProtocol(input: RunInput, opts: RunOptions): AsyncIterable<ProtocolEvent> {
    let lgInput = toLangGraphInput(input);
    if ("messages" in lgInput) {
      // Without readable state there is no earlier turn to recognize; the run proceeds as sent.
      const snap = await this.compiled
        .getState({ configurable: { thread_id: opts.threadId } })
        .catch(() => undefined);
      const messages = (snap?.values as ThreadStateValues | undefined)?.messages;
      lgInput = withoutResentTurn(lgInput, messages?.at(-1));
    }
    yield* streamProtocolEvents(this.compiled, withSkillSeed(lgInput, this.skillSeed), opts);
  }

  async getState(threadId: string, checkpointId?: string): Promise<ThreadState> {
    const config = {
      configurable: {
        thread_id: threadId,
        ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
      },
    };
    const snap = await this.compiled.getState(config);
    const checkpoint = checkpointFromConfig(snap.config);
    const parentCheckpoint = checkpointFromConfig(snap.parentConfig);
    return {
      threadId,
      checkpointId: snap.config.configurable?.checkpoint_id ?? "",
      checkpointNs: checkpoint?.checkpointNs ?? "",
      ...(checkpoint?.checkpointMap ? { checkpointMap: checkpoint.checkpointMap } : {}),
      values: (snap.values ?? {}) as ThreadStateValues,
      next: snap.next,
      createdAt: snap.createdAt ?? "",
      metadata: snap.metadata ?? {},
      ...(parentCheckpoint ? { parentCheckpoint } : {}),
      tasks: snapshotTasks(snap),
      awaitingInput: snapshotAwaitingInput(snap),
      interrupts: snapshotInterrupts(snap),
    };
  }

  async *getStateHistory(
    threadId: string,
    options?: StateHistoryOptions,
  ): AsyncIterable<ThreadState> {
    const checkpointNs = options?.checkpointNs;
    const config = {
      configurable: { thread_id: threadId, ...(checkpointNs ? { checkpoint_ns: checkpointNs } : {}) },
    };
    // The checkpointer only appends SQL LIMIT when it receives one; without it
    // the saver materializes every row for the thread and namespace at once.
    const listOptions = {
      ...(options?.limit != null ? { limit: options.limit } : {}),
      ...(options?.beforeCheckpointId != null
        ? { before: { configurable: { checkpoint_id: options.beforeCheckpointId } } }
        : {}),
    };
    for await (const snap of this.compiled.getStateHistory(config, listOptions)) {
      const checkpoint = checkpointFromConfig(snap.config);
      const parentCheckpoint = checkpointFromConfig(snap.parentConfig);
      yield {
        threadId,
        checkpointId: snap.config.configurable?.checkpoint_id ?? "",
        checkpointNs: checkpoint?.checkpointNs ?? checkpointNs ?? "",
        ...(checkpoint?.checkpointMap ? { checkpointMap: checkpoint.checkpointMap } : {}),
        values: (snap.values ?? {}) as ThreadStateValues,
        next: snap.next,
        createdAt: snap.createdAt ?? "",
        metadata: snap.metadata ?? {},
        ...(parentCheckpoint ? { parentCheckpoint } : {}),
        tasks: snapshotTasks(snap),
        awaitingInput: snapshotAwaitingInput(snap),
        interrupts: snapshotInterrupts(snap),
      };
    }
  }

  async updateState(threadId: string, values: unknown, asNode?: string): Promise<Checkpoint> {
    const config = { configurable: { thread_id: threadId } };
    const next = await this.compiled.updateState(config, values, asNode);
    return { checkpointId: next.configurable?.checkpoint_id ?? "", threadId };
  }
}

/** Compile the static Pizza Bot graph and its skill-derived subagents. */
export async function createPizzaBotAgent(
  systemPrompt: string,
  deps: RuntimeDeps,
): Promise<LangGraphAgent> {
  const requiresHitl = [...(deps.skills?.values() ?? [])]
    .some((skill) =>
      Object.entries(skill.interruptOn)
        .some(([ref, config]) => ref.startsWith("mcp:") && config !== false),
    );
  if (requiresHitl && !deps.checkpointer) {
    throw new Error(
      "A skill declares interruptOn; a checkpointer is required for HITL but none was provided.",
    );
  }
  const { compiled, skillSeed } = await assemblePizzaBot(systemPrompt, deps);
  return new LangGraphAgent(compiled as CompiledGraph, skillSeed);
}

export type { LangGraphAgent };

export { buildBackend } from "./backend.js";

// Export the production stream path for protocol conformance tests.
export { streamProtocolEvents, type ProtocolCapableGraph } from "./stream-protocol.js";
