import {
  BUILTIN_EVAL_TOOL_DESCRIPTION,
  BUILTIN_EVAL_TOOL_REF,
  BUILTIN_TOOL_REFS,
  ModelRegistry,
  ModelUnavailableError,
  type ModelDescriptor,
  projectAgentReadiness,
  automaticModelCatalog,
  selectModel,
  agentInfoOf,
  agentMcpServerIds,
  skillInfoOf,
  type AutomaticModelCatalog,
  type McpDependencyState,
  type ProviderInfo,
  type ResolvedProviderConfig,
  type RunInput,
  type RunOptions,
  type RunStatus,
  type RuntimeDeps,
  type ThreadState,
  type AgentAvailability,
  type AgentCatalog,
  type AgentCatalogEntry,
  type AgentInfo,
  type SkillCatalog,
  type SkillCatalogEntry,
  type SkillInfo,
  type ThreadActivityOutcome,
  attentionCount,
  DEFAULT_TITLE,
  prepareGraphInput,
  type GraphSpec,
  type ToolCatalog,
  pickJudgeModel,
  smallModelBeside,
} from "@pizza-bot/core";
import { createBuiltinProvider, registerBuiltinProviders, UnavailableChatModel } from "@pizza-bot/inference-providers";
import {
  compileGraphSpec,
  graphTodoTools,
  type AgentRootOptions,
  type LangGraphAgent,
  type LangGraphThreadGraph,
} from "@pizza-bot/runtime-langgraph";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  openPersistence,
  openAppDatabase,
  resolveLayout,
  TriggerStore,
  ThreadStore,
  FolderStore,
  TodoStore,
  SearchStore,
  SettingsStore,
  ProviderConfigStore,
  ThreadActivityStore,
  PushSubscriptionStore,
  ApprovalVerdictStore,
  CapabilityPreferencesStore,
  LocalFolderStore,
  RunMaintenance,
  TITLE_SYSTEM_PROMPT,
  buildTitleUserMessage,
  isDefaultTitle,
  messageRole,
  messageText,
  type AppDatabase,
  type AttachmentStore,
  type EvidenceStore,
  type IndexableMessage,
  type Persistence,
  type CapabilityPreferenceKey,
  type UpgradeBackupOptions,
} from "@pizza-bot/storage";
import {
  loadPlugins,
  createPluginHostContract,
  loadBuiltinSkills,
  loadUserSkills,
  loadUserAgents,
  loadUserMcpServers,
  expandMcpEnvVars,
  mergeAgentCatalogs,
  mergeSkillCatalogs,
  migrateSkillToolGrants,
  connectMcpServers,
  mcpEntriesFromRegistry,
  type McpClientPool,
  type McpConnectResult,
  type McpConnectionEvent,
  type LoadedPlugins,
} from "@pizza-bot/plugin-sdk";
import { McpHealthMonitor, type McpClientLike } from "./mcp-health-monitor.js";
import {
  pluginNameSchema,
  type McpServerEntry,
  type PluginMaterializerReason,
} from "@pizza-bot/plugin-api";
import apiPackage from "../package.json" with { type: "json" };
import {
  resolvePluginsDir,
  resolveExternalPluginsDirs,
  resolveBuiltinSkillsDir,
  resolveSkillsDir,
  resolveAgentsDir,
  resolveMemoriesDir,
  resolveAgentMemoryDir,
  resolveMcpConfig,
} from "./plugins-dir.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { RunManager, type RunChunk, type RunEnd } from "./run-manager.js";
import { GraphRegistry } from "./graph-registry.js";
import { GraphCatalog } from "./graph-catalog.js";
import type { ImportedPlugin } from "./plugin-import.js";
import { standardRunLauncher } from "./run-launcher.js";
import { TriggerService } from "./trigger-service.js";
import { TodoService, type AgentStatus, type CheckInPause } from "./todo-service.js";
import { SystemMessage, HumanMessage, type AIMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { GraphManager } from "./graph-manager.js";
import { isValidVapidSubject, PushNotifier, type PushSend } from "./push-notifications.js";
import { GroundingJudge, type DecisionJudge, type JudgeModel } from "./grounding-judge.js";
import {
  buildAgentGeneratorPrompt,
  buildSkillGeneratorPrompt,
  normalizeAgentDraft,
  normalizeSkillDraft,
  parseSkillDraftJson,
  type AgentDraft,
  type GeneratorTool,
  type SkillDraft,
} from "./skill-generator.js";
import {
  generateGraphDraft,
  type GraphDraft,
  type GraphGeneratorTool,
} from "./graph-generator.js";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { getLogger, redactDiagnosticText } from "@pizza-bot/logging";

const mcpLog = getLogger("mcp");
const LAST_RESORT_MODEL = "bedrock:global.anthropic.claude-sonnet-5";
const MAX_COMPILED_GRAPHS = 32;
const FOLLOW_UP_SWEEP_MS = 30_000;
const PLUGIN_HOST_CONTRACT = createPluginHostContract(apiPackage.version);

function stateAwaitsAction(state: ThreadState): boolean {
  if (state.awaitingInput === true || (state.interrupts?.length ?? 0) > 0) {
    return true;
  }
  return (state.tasks ?? []).some((task) => task.interrupts.length > 0);
}

/** Root and subgraph interrupts, once each: a subagent's pause appears in both. */
function pendingInterrupts(state: ThreadState): Array<{ id: string; value: unknown }> {
  const byId = new Map<string, { id: string; value: unknown }>();
  for (const interrupt of [
    ...(state.interrupts ?? []),
    ...(state.tasks ?? []).flatMap((task) => task.interrupts),
  ]) {
    if (!byId.has(interrupt.id)) byId.set(interrupt.id, interrupt);
  }
  return [...byId.values()];
}

function interruptIdsOf(state: ThreadState): string[] {
  return pendingInterrupts(state).map((interrupt) => interrupt.id);
}

/** What a paused run waits on: an `ask_user` question, or the gated tools awaiting approval. */
function pauseOf(interrupts: ReadonlyArray<{ value: unknown }> | undefined): CheckInPause {
  const tools: string[] = [];
  for (const pending of interrupts ?? []) {
    const value = pending.value as { actionRequests?: Array<{ name?: string; args?: { question?: unknown } }> };
    for (const request of value?.actionRequests ?? []) {
      if (request.name === "ask_user") {
        return typeof request.args?.question === "string" ? { question: request.args.question } : {};
      }
      if (request.name) tools.push(request.name);
    }
  }
  return tools.length > 0 ? { approval: tools } : {};
}

function terminalActivityOutcome(
  status: RunStatus,
): ThreadActivityOutcome | undefined {
  switch (status) {
    case "success":
    case "error":
    case "timeout":
    case "interrupted":
    case "cancelled":
      return status;
    default:
      return undefined;
  }
}

function threadActivityTitle(
  thread:
    | {
        title: string;
        lastMessage?: string;
      }
    | undefined,
): string {
  const title = thread?.title.trim();
  if (title && !isDefaultTitle(title)) return title;
  return thread?.lastMessage?.trim() || title || DEFAULT_TITLE;
}

export interface AgentHostOptions {
  dataRoot: string;
  modelId?: string;
  pluginsDir?: string | false;
  pushSend?: PushSend;
}

function resolveVapidSubject(env: NodeJS.ProcessEnv = process.env): { subject?: string } {
  const subject = env.PIZZA_VAPID_SUBJECT?.trim();
  if (!subject) return {};
  if (isValidVapidSubject(subject)) return { subject };
  console.warn("[push] ignoring PIZZA_VAPID_SUBJECT: expected a mailto: or https: URL");
  return {};
}

export interface McpServerListEntry {
  id: string;
  source: "user" | "plugin";
  pluginName?: string;
  entry: McpServerEntry;
  enabled: boolean;
  status: "loading" | "retrying" | "connected" | "error" | "crashed" | "disabled";
  toolCount: number;
  crashedAt?: string;
  detail?: string;
  dependentAgents: CapabilityAgentDependency[];
}

export interface McpServerToolInfo {
  name: string;
  description?: string;
}

export interface CapabilityAgentDependency {
  id: string;
  name: string;
  source: AgentCatalogEntry["source"];
  pluginName?: string;
  enabled: boolean;
}

export class CapabilityDependencyError extends Error {
  constructor(
    readonly code: "dependency_disabled" | "resource_in_use",
    readonly blockers: Array<{
      id: string;
      name?: string;
      reason?: "disabled" | "missing";
    }>,
  ) {
    super(
      code === "dependency_disabled"
        ? "Required MCP servers must be configured and enabled first."
        : "Enabled agents depend on this MCP server.",
    );
    this.name = "CapabilityDependencyError";
  }
}

type McpLifecycleState = Pick<
  McpServerListEntry,
  "status" | "toolCount" | "detail" | "crashedAt"
>;

function redactMcpEntry(entry: McpServerEntry): McpServerEntry {
  if ("command" in entry) {
    return {
      ...entry,
      ...(entry.env
        ? { env: Object.fromEntries(Object.keys(entry.env).map((key) => [key, "<redacted>"])) }
        : {}),
    };
  }
  return {
    ...entry,
    ...(entry.headers
      ? {
          headers: Object.fromEntries(
            Object.keys(entry.headers).map((key) => [key, "<redacted>"]),
          ),
        }
      : {}),
  };
}

function mergeShippedSkills(
  builtinSkills: SkillCatalog,
  pluginSkills: SkillCatalog,
): SkillCatalog {
  return new Map([...builtinSkills, ...pluginSkills]);
}

function skillPreferenceKey(skill: SkillCatalogEntry): CapabilityPreferenceKey {
  return {
    kind: "skill",
    source: skill.pluginName ? `plugin:${skill.pluginName}` : skill.source,
    id: skill.id,
  };
}

function agentPreferenceKey(agent: AgentCatalogEntry): CapabilityPreferenceKey {
  return {
    kind: "agent",
    source: agent.pluginName ? `plugin:${agent.pluginName}` : agent.source,
    id: agent.id,
  };
}

interface CapabilityProjection {
  ready: AgentCatalog;
  availability: AgentAvailability[];
  skills: SkillCatalog;
  rootSkills: string[];
}

function mcpPreferenceKey(
  id: string,
  source: "user" | "plugin",
  pluginName?: string,
): CapabilityPreferenceKey {
  return {
    kind: "mcp",
    source: pluginName ? `plugin:${pluginName}` : source,
    id,
  };
}

function statusOf(
  catalog: ToolCatalog,
  server: string,
  lifecycle: ReadonlyMap<string, McpLifecycleState>,
  health: Record<string, import("./mcp-health-monitor.js").McpServerHealth> = {},
): McpLifecycleState {
  const current = lifecycle.get(server);
  if (current) return { ...current };
  const crashed = health[server]?.status === "crashed" ? health[server] : undefined;
  if (crashed) {
    return {
      status: "crashed",
      toolCount: 0,
      ...(crashed.crashedAt ? { crashedAt: crashed.crashedAt } : {}),
      ...(crashed.detail ? { detail: crashed.detail } : {}),
    };
  }
  const tools = catalog[server];
  return tools ? { status: "connected", toolCount: tools.length } : { status: "error", toolCount: 0 };
}

function sameStringRecord(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftEntries = Object.entries(left ?? {});
  const rightKeys = Object.keys(right);
  return (
    leftEntries.length === rightKeys.length &&
    leftEntries.every(([key, value]) => right[key] === value)
  );
}

interface McpCapabilities {
  tools: Record<string, unknown>;
  catalog: ToolCatalog;
}

type McpCapabilityUpdate = (current: McpCapabilities) => McpCapabilities;

const keepMcpCapabilities: McpCapabilityUpdate = (current) => current;

/** Replaces one server's tools with those `source` holds for it, or drops them. */
function withMcpServer(
  current: McpCapabilities,
  server: string,
  source?: McpCapabilities,
): McpCapabilities {
  const owned = (name: string) => name.startsWith(`mcp:${server}:`);
  const tools = Object.fromEntries([
    ...Object.entries(current.tools).filter(([name]) => !owned(name)),
    ...Object.entries(source?.tools ?? {}).filter(([name]) => owned(name)),
  ]);
  const catalog: ToolCatalog = { ...current.catalog };
  delete catalog[server];
  const names = source?.catalog[server];
  if (names) catalog[server] = names;
  return { tools, catalog };
}

function mcpElectronRunAsNode(): boolean {
  const nodePath = process.env.PIZZA_MCP_NODE_PATH;
  if (!nodePath) return false;
  // The shell knows which binary it chose; a path comparison can't, because a
  // macOS sidecar runs from the Helper binary and a dev sidecar from system Node.
  const flag = process.env.PIZZA_MCP_ELECTRON_RUN_AS_NODE;
  if (flag !== undefined) return flag === "1";
  return Boolean(process.versions.electron) && nodePath === process.execPath;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function capabilityProjectionFingerprint(
  projection: CapabilityProjection,
  catalog: ToolCatalog,
): string {
  const grantedTools = [...projection.ready.values()].map((agent) => ({
    id: agent.id,
    servers: agent.declaredTools
      .filter((ref) => ref.startsWith("mcp:"))
      .map((ref) => ref.split(":")[1]!)
      .filter((server, index, servers) => servers.indexOf(server) === index)
      .map((server) => [server, catalog[server] ?? []] as const),
  }));
  return JSON.stringify({
    availability: projection.availability,
    grantedTools,
    skills: [...projection.skills.keys()],
    rootSkills: projection.rootSkills,
  });
}

function aiMessageText(reply: { content: unknown }): string {
  const content = reply.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) =>
      typeof c === "object" && c !== null && "text" in c
        ? String((c as { text?: string }).text ?? "")
        : "",
    )
    .join("");
}

function toolDescription(tool: unknown, fallback: string): string {
  if (!tool || typeof tool !== "object" || !("description" in tool)) return fallback;
  const description = (tool as { description?: unknown }).description;
  return typeof description === "string" && description.trim()
    ? description.trim()
    : fallback;
}

function toolInputSchema(tool: unknown): unknown {
  if (!tool || typeof tool !== "object" || !("schema" in tool)) return undefined;
  try {
    return toJsonSchema((tool as { schema: Parameters<typeof toJsonSchema>[0] }).schema);
  } catch {
    return undefined;
  }
}

/** A graph thread's spec was deleted or no longer parses. */
export class GraphSpecMissingError extends Error {
  constructor(graphId: string) {
    super(`Graph ${graphId} does not exist or does not parse.`);
    this.name = "GraphSpecMissingError";
  }
}

export class AgentHost {
  readonly runs: RunManager;

  readonly triggers: TriggerStore;
  readonly triggerService: TriggerService;
  readonly graphRegistry: GraphRegistry;
  readonly graphCatalog: GraphCatalog;
  /** Keyed by spec contents, least recently used first: paused runs keep older versions of a graph alive. */
  private readonly compiledGraphs = new Map<string, LangGraphThreadGraph>();

  readonly threadStore: ThreadStore;
  readonly folderStore: FolderStore;
  readonly todoStore: TodoStore;
  readonly todoService: TodoService;
  private followUpTimer: ReturnType<typeof setInterval> | undefined;
  readonly search: SearchStore;
  readonly settings: SettingsStore;
  readonly providerConfigs: ProviderConfigStore;
  readonly threadActivity: ThreadActivityStore;
  readonly pushNotifications: PushNotifier;
  readonly pushSubscriptions: PushSubscriptionStore;
  readonly approvalVerdicts: ApprovalVerdictStore;
  readonly groundingJudge: GroundingJudge;
  readonly capabilityPreferences: CapabilityPreferencesStore;
  readonly localFolders: LocalFolderStore;
  modelId: string;
  readonly attachments?: AttachmentStore;
  readonly evidence?: EvidenceStore;

  private readonly appDb: AppDatabase;
  private readonly explicitModelId: string | null;

  private graphs?: GraphManager;
  private readonly warmup: Promise<void>;
  private readinessState: "warming" | "ready" | "failed" = "warming";

  private skillsDir?: string | false;
  private memoriesDir?: string | false;
  private agentMemoryDir?: string | false;
  private builtinSkills?: SkillCatalog;
  private pluginSkills?: SkillCatalog;
  private skillInventory: SkillCatalog = new Map();
  private agentsDir?: string | false;
  private pluginAgents?: AgentCatalog;
  private agentInventory: AgentCatalog = new Map();
  private appliedCapabilityProjection = "";
  private mcpConfigPath?: string | false;
  private pluginMcpServers?: Record<string, McpServerEntry>;
  private providerMcpEnv?: Record<string, string>;
  private pluginsImpl?: LoadedPlugins;
  private pluginDirs?: string | readonly string[] | false;
  // The one plugins dir the host owns for read/write installs; scanned dirs it only reads.
  private pluginsInstallDir?: string | false;
  private pluginMaterializationsDir?: string | false;
  private readonly mcpHealth = new McpHealthMonitor();
  private readonly mcpLifecycle = new Map<string, McpLifecycleState>();
  private mcpTools: Record<string, unknown> = {};
  private mcpCatalog: ToolCatalog = {};
  private mcpClient?: McpClientPool | undefined;
  private pendingMcpCapabilities: McpCapabilityUpdate | undefined;
  private mcpCapabilityUpdates: Promise<void> = Promise.resolve();
  private mcpCapabilityApplies: Promise<void> = Promise.resolve();
  private mcpCapabilityDrainScheduled = false;
  private mcpReloads: Promise<void> = Promise.resolve();
  private readonly mcpRetirements = new Set<Promise<void>>();
  private initialMcpStartup: Promise<void> = Promise.resolve();
  private readonly mcpRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closing = false;

  private constructor(
    readonly persistence: Persistence,
    readonly dataRoot: string,
    explicitModelId: string | undefined,
    appDbPath: string,
    attachmentsDir: string | false,
    evidenceDir: string | false,
    warm: (host: AgentHost) => Promise<GraphManager>,
    pushSend: PushSend | undefined,
    upgradeBackup: UpgradeBackupOptions | undefined,
  ) {
    this.runs = new RunManager((input, opts) => this.streamRunReady(input, opts));
    // All app stores share one SQLite handle and one close owner.
    this.appDb = openAppDatabase(appDbPath, attachmentsDir || undefined, upgradeBackup, evidenceDir || undefined);
    this.triggers = this.appDb.triggers;
    this.threadStore = this.appDb.threadStore;
    this.folderStore = this.appDb.folders;
    this.todoStore = this.appDb.todos;
    this.search = this.appDb.search;
    this.settings = this.appDb.settings;
    this.providerConfigs = this.appDb.providerConfigs;
    this.threadActivity = this.appDb.threadActivity;
    this.pushSubscriptions = this.appDb.pushSubscriptions;
    this.pushNotifications = new PushNotifier({
      subscriptions: this.pushSubscriptions,
      activity: this.threadActivity,
      ...(pushSend ? { send: pushSend } : {}),
      ...resolveVapidSubject(),
      badgeCount: () => attentionCount(this.threadStore.list(1000), this.todoService.list()),
    });
    this.pushNotifications.start();
    this.approvalVerdicts = this.appDb.approvalVerdicts;
    this.capabilityPreferences = this.appDb.capabilityPreferences;
    this.localFolders = this.appDb.localFolders;
    this.explicitModelId = explicitModelId ?? process.env.PIZZA_MODEL ?? null;
    this.modelId = this.selectDefaultModel();
    if (this.appDb.attachments) this.attachments = this.appDb.attachments;
    if (this.appDb.evidence) this.evidence = this.appDb.evidence;
    this.groundingJudge = new GroundingJudge({
      evidence: this.evidence,
      resolveJudge: () => this.resolveJudgeModel(),
    });
    this.graphRegistry = new GraphRegistry(resolveLayout(dataRoot).graphsDir);
    this.graphCatalog = new GraphCatalog(this.graphRegistry, async () => {
      await this.warmup.catch(() => {});
      return this.pluginsImpl?.graphs;
    });
    this.triggerService = new TriggerService(standardRunLauncher(this.runs), this.triggers, {
      awaitsInput: async (threadId) => stateAwaitsAction(await (await this.threadGraph(threadId)).getState(threadId)),
      bindAgent: (threadId, agentId) => {
        this.threadStore.ensure({ threadId, agentId, source: "trigger" });
      },
      todoCheckIn: (trigger, occurrence) => this.todoService.resolveCheckIn(trigger, occurrence),
      todoCheckInCutOff: (todoId, threadId, note, earlierProcess) =>
        this.todoService.recordCutOff(todoId, threadId, note, earlierProcess),
    });
    this.todoService = new TodoService({
      todos: this.todoStore,
      threads: this.threadStore,
      triggers: this.triggers,
      scheduler: () => this.triggerService,
      // Until its end is recorded, a paused check-in has not yet marked its thread as waiting.
      isRunning: (threadId) => this.isThreadRunning(threadId) || this.endingRuns.has(threadId),
      cancelRun: (threadId) => {
        this.runs.cancel(threadId);
      },
      agentStatus: (agentId) => this.agentStatus(agentId),
      readyAgents: () =>
        (this.graphs?.agentAvailability() ?? [])
          .filter((state) => state.status === "ready")
          .flatMap((state) => {
            const status = this.agentStatus(state.id);
            return status ? [{ id: state.id, ...status }] : [];
          }),
      announce: (threadId) => {
        const messageId = `msg_${randomUUID()}`;
        this.threadActivity.append({
          eventId: `${threadId}:${messageId}`,
          threadId,
          runId: messageId,
          outcome: "message",
          interruptIds: [],
          threadTitle: threadActivityTitle(this.threadStore.get(threadId)),
        });
      },
      readMessages: async (threadId) => {
        await this.warmup;
        const state = await (await this.threadGraph(threadId)).getState(threadId);
        const messages = (state.values as { messages?: IndexableMessage[] } | undefined)?.messages ?? [];
        return messages.flatMap((message) => {
          const role = messageRole(message);
          const text = messageText(message).trim();
          if (!text || (role !== "human" && role !== "ai")) return [];
          return [{ role: role === "human" ? ("user" as const) : ("assistant" as const), text }];
        });
      },
      deleteThreads: (threadIds) => {
        for (const threadId of threadIds) {
          this.deleteThread(threadId).catch((error: unknown) => {
            console.warn(`[todos] removing work thread ${threadId} failed:`, error);
          });
        }
      },
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    this.runMaintenance = new RunMaintenance({
      threadStore: this.threadStore,
      search: this.search,
      getMessages: async (threadId) => {
        await this.warmup;
        const state = await (await this.threadGraph(threadId)).getState(threadId);
        return (state.values as { messages?: IndexableMessage[] } | undefined)?.messages ?? [];
      },
      generateTitle: async (userMessage, assistantMessage) => {
        await this.warmup;
        const model = await this.graphs?.buildDefaultModel();
        if (!model) return undefined;
        const reply = (await model.invoke([
          new SystemMessage(TITLE_SYSTEM_PROMPT),
          new HumanMessage(buildTitleUserMessage(userMessage, assistantMessage)),
        ])) as AIMessage;
        return aiMessageText(reply);
      },
      log: (m) => console.log(m),
    });
    const recordRunEnd = ({ threadId, runId, status, inputType, error, staleResume, shutdown }: RunEnd) => {
      // A run the shutdown cancelled stays open, as a crash leaves it.
      if (!shutdown) this.threadActivity.closeRun(threadId, runId);
      // A refused stale answer changed nothing; the client reloads the pause that is still pending.
      if (staleResume) return;
      const outcome = terminalActivityOutcome(status);
      if (!outcome) return;
      this.endingRuns.set(threadId, (this.endingRuns.get(threadId) ?? 0) + 1);
      if (status === "cancelled" && this.closing) {
        const cut = this.threadStore.get(threadId);
        if (cut?.background && cut.todoId) {
          this.todoService.recordCutOff(cut.todoId, threadId, "The app closed before this check-in finished.");
        }
      }
      void this.queueThreadMaintenance(threadId, async () => {
        let interruptIds: string[] = [];
        let released = false;
        try {
          // The checkpoint already contains the pending interrupt. Reindexing only
          // persists sidebar metadata, making the paused thread discoverable again.
          if (status === "interrupted") {
            interruptIds = await this.readThreadInterruptIds(threadId);
            void this.prewarmGrounding(threadId);
            this.threadStore.ensure({ threadId });
            const background = this.threadStore.get(threadId)?.background;
            if (background && !this.todoService.holdsWork(threadId)) {
              // Taken back, reassigned, or completed while it ran: nobody should answer this pause.
              released = true;
              this.todoService.releasePause(threadId);
              this.threadStore.update(threadId, { awaitingAction: false });
              await this.runMaintenance.reindexThread(threadId);
              return;
            }
            // A paused check-in is listed as waiting; only its updates and failures are news.
            this.threadStore.update(threadId, { awaitingAction: true, ...(background ? {} : { unread: true }) });
            if (background) {
              await this.isolated("record a check-in pause", async () => {
                const state = await (await this.threadGraph(threadId)).getState(threadId);
                this.todoService.recordPause(threadId, pauseOf(pendingInterrupts(state)));
              });
            }
            await this.runMaintenance.reindexThread(threadId);
            return;
          }
          const ended = this.threadStore.get(threadId);
          if (ended?.background) {
            if (status === "error" || status === "timeout") {
              await this.isolated("record a failed check-in", async () =>
                this.todoService.recordFailure(threadId, error ?? (status === "timeout" ? "The check-in timed out." : "The check-in failed.")),
              );
            }
          }
          await this.runMaintenance.onRunEnd(threadId);
          // A work thread whose Todo moved on keeps no pause the user could answer.
          const awaitingAction =
            ended?.background && !this.todoService.holdsWork(threadId)
              ? false
              : await this.readThreadAwaitingAction(threadId, inputType === "resume");
          // Maintenance creates a missing thread row; unread marking must follow it.
          // Cancelled runs produce no result worth marking unread. A check-in's news is
          // its Todo's unread mark (notify_user, or a recorded failure), not its thread's.
          if (!ended?.background && (status === "error" || status === "success")) {
            this.threadStore.update(threadId, { unread: true, awaitingAction });
          } else {
            this.threadStore.update(threadId, { awaitingAction });
          }
        } finally {
          const ending = (this.endingRuns.get(threadId) ?? 1) - 1;
          if (ending > 0) this.endingRuns.set(threadId, ending);
          else this.endingRuns.delete(threadId);
          const thread = this.threadStore.get(threadId);
          // A check-in that finished on its own is not news; one waiting on the user is.
          if (thread?.background && outcome !== "interrupted" && !this.closing) this.todoService.runEnded(threadId);
          if (!released && (!thread?.background || outcome === "interrupted")) {
            this.threadActivity.append({
              eventId: `${threadId}:${runId}`,
              threadId,
              runId,
              outcome,
              interruptIds,
              threadTitle: threadActivityTitle(thread),
            });
          }
        }
      });
    };
    this.runStartUnsub = this.runs.onStart(({ threadId, runId, input }) => {
      // Only chat threads report a cut-off run.
      if ("graphInput" in input || this.threadStore.get(threadId)?.graphId) return;
      this.threadActivity.openRun(threadId, runId);
    });
    this.runEndUnsub = this.runs.onEnd(recordRunEnd);
    this.warmup = warm(this).then(
      (graphs) => {
        this.graphs = graphs;
        this.readinessState = "ready";
        if (this.closing) return;
        this.initialMcpStartup = this.reloadMcpServers().catch((err) => {
          console.error("[mcp] initial background startup failed:", err);
        });
      },
      (err: unknown) => {
        this.readinessState = "failed";
        throw err;
      },
    );
  }

  private readonly runStartUnsub: () => void;
  private readonly runEndUnsub: () => void;
  /** Runs per thread whose end is still being recorded. */
  private readonly endingRuns = new Map<string, number>();
  private readonly runMaintenance: RunMaintenance;
  private readonly maintenanceByThread = new Map<string, Promise<void>>();
  private readonly pendingDeletes = new Map<string, Promise<boolean>>();
  private readonly deletionFences = new Map<string, () => void>();

  // Fences new runs, drains maintenance, then removes app metadata and checkpoint
  // history before releasing the thread id. Concurrent deletes share one operation.
  deleteThread(threadId: string): Promise<boolean> {
    const pending = this.pendingDeletes.get(threadId);
    if (pending) return pending;

    const deletion = this.deleteThreadResources(threadId).finally(() => {
      if (this.pendingDeletes.get(threadId) === deletion) {
        this.pendingDeletes.delete(threadId);
      }
    });
    this.pendingDeletes.set(threadId, deletion);
    return deletion;
  }

  private async deleteThreadResources(threadId: string): Promise<boolean> {
    let releaseRunDeletion = this.deletionFences.get(threadId);
    if (!releaseRunDeletion) {
      releaseRunDeletion = await this.runs.beginThreadDeletion(threadId);
      this.deletionFences.set(threadId, releaseRunDeletion);
    }
    let completed = false;
    try {
      await this.waitForThreadMaintenance(threadId);
      this.attachments?.deleteByThread(threadId);
      this.evidence?.deleteByThread(threadId);
      this.threadActivity.deleteByThread(threadId);
      this.approvalVerdicts.deleteByThread(threadId);
      const deleted = this.threadStore.delete(threadId);
      // Startup recovery would otherwise relaunch a paused trigger run on the deleted thread.
      this.triggers.killWaitingOccurrencesForThread(threadId, "thread deleted", new Date().toISOString());
      this.search.deleteThread(threadId);
      this.todoStore.forgetThread(threadId);
      // SqliteSaver.deleteThread skips its lazy schema setup on an unopened database.
      await this.persistence.checkpointer.getTuple({
        configurable: { thread_id: threadId, checkpoint_ns: "" },
      });
      await this.persistence.checkpointer.deleteThread(threadId);
      completed = true;
      return deleted;
    } finally {
      // Partial deletion must remain fenced so a new run cannot recreate state.
      // A later retry reuses and releases this fence after cleanup succeeds.
      if (completed) {
        this.deletionFences.delete(threadId);
        releaseRunDeletion();
      }
    }
  }

  // Serialize maintenance per thread so deletion cannot race reindex/title writes.
  private queueThreadMaintenance(threadId: string, task: () => Promise<void>): Promise<void> {
    const prior = this.maintenanceByThread.get(threadId) ?? Promise.resolve();
    const queued = prior.catch(() => {}).then(task);
    this.maintenanceByThread.set(threadId, queued);
    const clear = () => {
      if (this.maintenanceByThread.get(threadId) === queued) this.maintenanceByThread.delete(threadId);
    };
    void queued.then(clear, clear);
    return queued;
  }

  private async waitForThreadMaintenance(threadId: string): Promise<void> {
    await this.maintenanceByThread.get(threadId);
  }

  // Run-end side effects and thread deletes both write through the app stores; drain
  // them before closing so no maintenance task writes into a closed database.
  private async drainMaintenance(): Promise<void> {
    await Promise.allSettled([
      ...this.pendingDeletes.values(),
      ...this.maintenanceByThread.values(),
    ]);
  }

  async clearThreadAwaitingAction(threadId: string, answer?: unknown): Promise<void> {
    await this.queueThreadMaintenance(threadId, async () => {
      this.threadStore.update(threadId, { awaitingAction: false });
      if (answer !== undefined) this.todoService.recordAnswer(threadId, answer);
    });
  }

  suspendForSystemSleep(): void {
    this.triggerService.pauseForSystemSleep();
  }

  async resumeFromSystemSleep(): Promise<void> {
    try {
      await this.reloadMcpServers();
    } finally {
      this.triggerService.recoverAfterSystemSleep();
    }
  }

  private async readThreadAwaitingAction(
    threadId: string,
    resumeFallback: boolean,
  ): Promise<boolean> {
    const thread = this.threadStore.get(threadId);
    const recorded = resumeFallback || (thread?.awaitingAction ?? false);
    // The assistant's graph, which reads an unready agent's thread, cannot see its pending approvals.
    if (thread?.agentId && !this.graphs?.hasRootAgent(thread.agentId)) return recorded;
    try {
      return stateAwaitsAction(await (await this.threadGraph(threadId)).getState(threadId));
    } catch {
      return recorded;
    }
  }

  /** A paused action is graded while it waits, so the reviewer's card opens already judged. */
  private async prewarmGrounding(threadId: string): Promise<void> {
    try {
      this.groundingJudge.prewarm(threadId, await (await this.threadGraph(threadId)).getState(threadId));
    } catch (err) {
      console.error("[grounding] could not read the paused thread to grade it:", err);
    }
  }

  private async resolveJudgeModel(): Promise<JudgeModel | DecisionJudge | undefined> {
    await this.warmup;
    const graphs = this.graphs;
    if (!graphs) return undefined;
    const setting = this.settings.get().groundingJudge;
    if (setting === "off") return undefined;
    const chatModelIds = async () => (await graphs.listModelCatalog()).models.map((m) => m.id);
    const id = pickJudgeModel(setting, graphs.defaultModelId(), setting === "auto" ? await chatModelIds() : []);
    if (!id) return undefined;
    if (setting !== "auto" && (await graphs.decisionModels()).some((m) => `${m.provider}:${m.id}` === id)) {
      return {
        id,
        decisions: await graphs.decisionModel(id),
        // Same provider only: the user chose where cited sources may be sent.
        resolveFallback: async () => {
          const fallback = smallModelBeside(id, await chatModelIds());
          return fallback ? { id: fallback, model: await graphs.buildModel(fallback) } : undefined;
        },
      };
    }
    // Built per read so a reconfigured provider's credentials take effect at once.
    return { id, model: await graphs.buildModel(id) };
  }

  private async readThreadInterruptIds(threadId: string): Promise<string[]> {
    try {
      return interruptIdsOf(await (await this.threadGraph(threadId)).getState(threadId));
    } catch {
      return [];
    }
  }

  get agent(): LangGraphAgent {
    if (!this.graphs) {
      throw new Error("AgentHost accessed before warmup completed — await host.whenReady() first.");
    }
    return this.graphs.agent;
  }

  get readiness(): "warming" | "ready" | "failed" {
    return this.readinessState;
  }

  async toolCatalog(): Promise<ToolCatalog> {
    await this.warmup;
    return this.mcpCatalog;
  }

  mcpToolDescription(ref: string): string | undefined {
    return toolDescription(this.mcpTools[ref], "") || undefined;
  }

  async skillCatalog(): Promise<SkillInfo[]> {
    await this.warmup;
    const usedBy = this.skillClaims();
    return [...this.skillInventory.values()].map((skill) => {
      const agents = usedBy.get(skill.id);
      return {
        ...skillInfoOf(skill),
        enabled: this.skillEnabled(skill),
        ...(agents ? { usedBy: agents } : {}),
      };
    });
  }

  async agentCatalog(): Promise<AgentInfo[]> {
    await this.warmup;
    const states = new Map(
      (this.graphs?.agentAvailability() ?? []).map((state) => [state.id, state]),
    );
    const servers = new Map((await this.listMcpServers()).map((server) => [server.id, server]));
    return [...this.agentInventory.values()].map((agent) => {
      const enabled = this.agentEnabled(agent);
      const state = states.get(agent.id);
      return {
        ...agentInfoOf(agent),
        enabled,
        status: enabled ? state?.status ?? "unavailable" : "disabled",
        ...(!enabled
          ? { statusDetail: "Disabled" }
          : state?.detail
            ? { statusDetail: state.detail }
            : {}),
        mcpDependencies: agentMcpServerIds(agent).map((id) => {
          const server = servers.get(id);
          return server
            ? { id, enabled: server.enabled, status: server.status }
            : { id, enabled: false, status: "missing" as const };
        }),
      };
    });
  }

  async agentsDirectory(): Promise<string | false> {
    await this.warmup;
    return this.agentsDir ?? false;
  }

  async agentDefinition(id: string): Promise<AgentCatalogEntry | undefined> {
    await this.warmup;
    return this.agentInventory.get(id);
  }

  /** Skill id → ids of every installed agent that mounts it, enabled or not. */
  private skillClaims(): Map<string, string[]> {
    const claims = new Map<string, string[]>();
    for (const agent of this.agentInventory.values()) {
      for (const skill of agent.skills) claims.set(skill, [...(claims.get(skill) ?? []), agent.id]);
    }
    return claims;
  }

  async skillsDirectory(): Promise<string | false> {
    await this.warmup;
    return this.skillsDir ?? false;
  }

  /** Where one agent's private notes live, whether or not Memory is on in Settings. */
  async agentMemoryFile(agentId: string): Promise<string | undefined> {
    await this.warmup;
    if (!this.agentMemoryDir || !/^[a-z0-9][a-z0-9_-]*$/i.test(agentId)) return undefined;
    return join(this.agentMemoryDir, agentId, "AGENTS.md");
  }

  async memoriesDirectory(): Promise<string | false> {
    await this.warmup;
    if (!this.settings.get().enableMemories) return false;
    return this.memoriesDir ?? false;
  }

  async skillFor(id: string): Promise<SkillCatalogEntry | undefined> {
    await this.warmup;
    return this.skillInventory.get(id);
  }

  private skillEnabled(skill: SkillCatalogEntry): boolean {
    return this.capabilityPreferences.get(skillPreferenceKey(skill)) ?? true;
  }

  // Without a stored preference an agent follows its MCP servers, so a server that
  // ships disabled takes its agents with it until the user turns it on.
  private agentEnabled(agent: AgentCatalogEntry): boolean {
    return (
      this.capabilityPreferences.get(agentPreferenceKey(agent)) ??
      !agentMcpServerIds(agent).some(
        (id) => this.mcpLifecycle.get(id)?.status === "disabled",
      )
    );
  }

  private dependentAgents(serverId: string): CapabilityAgentDependency[] {
    return [...this.agentInventory.values()]
      .filter((agent) => agentMcpServerIds(agent).includes(serverId))
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        source: agent.source,
        ...(agent.pluginName ? { pluginName: agent.pluginName } : {}),
        enabled: this.agentEnabled(agent),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async generateSkillDraft(prompt: string): Promise<SkillDraft> {
    await this.warmup;
    const model = await this.graphs!.buildDefaultModel();
    const reply = (await model.invoke([
      new SystemMessage(buildSkillGeneratorPrompt()),
      new HumanMessage(prompt),
    ])) as AIMessage;
    return normalizeSkillDraft(parseSkillDraftJson(aiMessageText(reply)));
  }

  async generateAgentDraft(prompt: string): Promise<AgentDraft> {
    await this.warmup;
    await this.initialMcpStartup;
    const model = await this.graphs!.buildDefaultModel();

    const catalog = await this.toolCatalog();
    const tools: GeneratorTool[] = [
      {
        ref: BUILTIN_EVAL_TOOL_REF,
        description: BUILTIN_EVAL_TOOL_DESCRIPTION,
      },
      ...Object.entries(catalog).flatMap(([server, names]) => [
        {
          ref: `mcp:${server}:*`,
          description: `All connected tools from the ${server} server.`,
        },
        ...names.map((name) => {
          const ref = `mcp:${server}:${name}`;
          return {
            ref,
            description: toolDescription(this.mcpTools[ref], name),
          };
        }),
      ]),
    ];

    const reply = (await model.invoke([
      new SystemMessage(buildAgentGeneratorPrompt(tools)),
      new HumanMessage(prompt),
    ])) as AIMessage;

    return normalizeAgentDraft(parseSkillDraftJson(aiMessageText(reply)), tools);
  }

  async generateGraphDraft(prompt: string): Promise<GraphDraft> {
    await this.warmup;
    await this.initialMcpStartup;
    const model = await this.graphs!.buildDefaultModel();

    const catalog = await this.toolCatalog();
    const builtinTodos = graphTodoTools(this.todoService);
    const tools: GraphGeneratorTool[] = [
      ...Object.entries(catalog).flatMap(([server, names]) =>
        names.map((name) => {
          const ref = `mcp:${server}:${name}`;
          const inputSchema = toolInputSchema(this.mcpTools[ref]);
          return {
            ref,
            description: toolDescription(this.mcpTools[ref], name),
            ...(inputSchema === undefined ? {} : { inputSchema }),
          };
        }),
      ),
      ...Object.entries(builtinTodos).map(([ref, builtinTool]) => {
        const inputSchema = toolInputSchema(builtinTool);
        return {
          ref,
          description: toolDescription(builtinTool, ref),
          ...(inputSchema === undefined ? {} : { inputSchema }),
        };
      }),
    ];
    const ready = new Set(
      (this.graphs?.agentAvailability() ?? []).filter((s) => s.status === "ready").map((s) => s.id),
    );
    const agents = [...this.agentInventory.values()]
      .filter((agent) => this.agentEnabled(agent) && ready.has(agent.id))
      .map(({ id, name, description }) => ({ id, name, description }));
    const decisionModels = (await this.graphs!.decisionModels()).map((model) => ({
      id: `${model.provider}:${model.id}`,
      displayName: model.displayName,
    }));
    const listing = await this.graphRegistry.list();
    const takenIds = new Set([
      ...listing.graphs.map((graph) => graph.id),
      ...listing.invalid.map(({ file }) => file.replace(/\.json$/, "")),
    ]);

    return generateGraphDraft(
      async (messages) => aiMessageText((await model.invoke(messages)) as AIMessage),
      prompt,
      { tools, agents, decisionModels, takenIds },
    );
  }

  get plugins(): LoadedPlugins | undefined {
    return this.pluginsImpl;
  }

  whenReady(): Promise<void> {
    return this.warmup;
  }

  async startAutomations(): Promise<void> {
    await this.whenInitialMcpSettled();
    if (this.closing) return;
    this.triggerService.start();
    this.followUpTimer ??= setInterval(() => {
      if (!this.closing) void this.isolated("wake Todos with pending work", () => this.todoService.sweepPendingWakes());
    }, FOLLOW_UP_SWEEP_MS);
    this.followUpTimer.unref();
    void this.isolated("wake Todos with pending work", () => this.todoService.sweepPendingWakes());
  }

  /** Runs a Todo side step of run-end handling so its failure cannot skip the rest. */
  private async isolated(what: string, step: () => Promise<void> | void): Promise<void> {
    try {
      await step();
    } catch (error) {
      console.warn(`[todos] failed to ${what}:`, error);
    }
  }

  private async whenInitialMcpSettled(): Promise<void> {
    await this.warmup;
    await this.initialMcpStartup;
  }

  /** Whether the thread's last run was lost with the server that ran it. */
  wasRunCutOff(threadId: string): boolean {
    return !this.isThreadRunning(threadId) && this.threadActivity.hasOpenRun(threadId);
  }

  /** Whether the thread has a run pending or in progress. */
  isThreadRunning(threadId: string): boolean {
    return this.runs.isRunning(threadId);
  }

  private async *streamRunReady(input: RunInput, opts: RunOptions): AsyncIterable<RunChunk> {
    const target = await this.runTarget(input, opts);
    yield* target.graph.streamRun(target.input, target.opts);
  }

  /** The graph a run executes on, with the configurable keys that only select it removed. */
  private async runTarget(
    input: RunInput,
    opts: RunOptions,
  ): Promise<{ graph: LangGraphThreadGraph; opts: RunOptions; input: RunInput }> {
    const requestedGraph = opts.configurable?.graph_id;
    const graphId =
      typeof requestedGraph === "string" && requestedGraph.length > 0
        ? requestedGraph
        : this.threadStore.get(opts.threadId)?.graphId;
    if (graphId) return this.graphRunTarget(graphId, input, opts);
    const { agent, cleaned } = await this.resolveTurn(opts);
    return { graph: agent, opts: cleaned, input };
  }

  /**
   * An agent thread's graph, for its state; a model that is gone doesn't block it. Only an agent that is missing or
   * not ready reads through the assistant; any other failure surfaces, since the
   * assistant's graph cannot see the agent's pending approvals.
   */
  private async agentThreadGraph(
    agentId: string,
    background: boolean,
    modelId: string | undefined,
  ): Promise<LangGraphThreadGraph> {
    if (!this.graphs!.hasRootAgent(agentId)) return this.agent;
    return this.graphs!.rootAgentForState(agentId, modelId, this.todoTools(background));
  }

  private todoTools(background: boolean): AgentRootOptions {
    return background ? { ambient: this.todoService } : { ownedTodos: this.todoService };
  }

  /** Enabled agents only, with whether they can run now. */
  private agentStatus(agentId: string): AgentStatus | undefined {
    const state = this.graphs?.agentAvailability().find((candidate) => candidate.id === agentId);
    const definition = this.agentInventory.get(agentId);
    if (!state || !definition) return undefined;
    return {
      name: state.name,
      description: definition.description,
      ready: state.status === "ready",
      ...(state.detail ? { detail: state.detail } : {}),
    };
  }

  private async graphRunTarget(
    graphId: string,
    input: RunInput,
    opts: RunOptions,
  ): Promise<{ graph: LangGraphThreadGraph; opts: RunOptions; input: RunInput }> {
    const thread = this.threadStore.get(opts.threadId);
    // A thread's checkpoints belong to one graph; another graph would misread them.
    if (thread && thread.graphId !== graphId) {
      throw new Error(`Thread ${opts.threadId} does not run graph ${graphId}.`);
    }
    // Created before anything can fail: run-end maintenance would otherwise create a
    // row without the graph, and recovery could never use the thread.
    if (!thread) {
      this.threadStore.create({
        threadId: opts.threadId,
        graphId,
        title: graphId,
        source: opts.configurable?.source === "trigger" ? "trigger" : "user",
      });
    }
    await this.warmup;
    if ("messages" in input) {
      throw new Error("A graph run accepts graph input or a resume, not chat messages.");
    }
    const spec = await this.runSpec(opts.threadId, graphId);
    const graph = this.compiledGraph(spec);
    if (!thread) this.threadStore.update(opts.threadId, { title: spec.name });
    let preparedInput = input;
    if ("graphInput" in input) {
      this.threadStore.pinGraphSpec(opts.threadId, spec);
      const withDefaults = prepareGraphInput(spec, input.graphInput, { strict: false });
      if (withDefaults.ok) preparedInput = { ...input, graphInput: withDefaults.input };
    }
    const cleaned = { ...opts };
    if (opts.configurable) {
      const { graph_id: _graphId, model: _model, ...rest } = opts.configurable;
      cleaned.configurable = rest;
    }
    return { graph, opts: cleaned, input: preparedInput };
  }

  /** The graph whose checkpoints a thread holds: its graph run, its agent, or the assistant. */
  async threadGraph(threadId: string): Promise<LangGraphThreadGraph> {
    await this.warmup;
    const thread = this.threadStore.get(threadId);
    if (thread?.graphId) return this.compiledGraph(await this.runSpec(threadId, thread.graphId));
    if (thread?.agentId) return this.agentThreadGraph(thread.agentId, thread.background === true, thread.modelId);
    return this.agent;
  }

  /** The graph that writes a new conversation's state, for the agent or else the assistant. */
  async conversationGraph(agentId?: string, modelId?: string): Promise<LangGraphThreadGraph> {
    await this.warmup;
    return agentId ? this.agentThreadGraph(agentId, false, modelId) : this.agent;
  }

  /** The spec a graph thread runs; undefined for other threads and for a spec that is gone. */
  async threadGraphSpec(threadId: string): Promise<GraphSpec | undefined> {
    const graphId = this.threadStore.get(threadId)?.graphId;
    if (!graphId) return undefined;
    return this.threadStore.graphSpec(threadId) ?? (await this.graphCatalog.get(graphId));
  }

  private async runSpec(threadId: string, graphId: string): Promise<GraphSpec> {
    const spec = await this.threadGraphSpec(threadId);
    if (!spec) throw new GraphSpecMissingError(graphId);
    return spec;
  }

  private compiledGraph(spec: GraphSpec): LangGraphThreadGraph {
    const fingerprint = JSON.stringify(spec);
    const builtinTodos = graphTodoTools(this.todoService);
    const graph =
      this.compiledGraphs.get(fingerprint) ??
      compileGraphSpec(spec, {
        ...(this.persistence.checkpointer ? { checkpointer: this.persistence.checkpointer } : {}),
        agentFor: async (modelId, agentId) =>
          agentId ? (await this.graphs!.rootAgentFor(agentId, modelId ?? this.modelId)).agent : this.agentFor(modelId),
        modelFor: (modelId) => this.graphs!.buildModel(modelId ?? this.modelId),
        decisionModelFor: (modelId) => this.graphs!.decisionModel(modelId),
        tool: (ref) =>
          (this.mcpTools[ref] as StructuredToolInterface | undefined) ??
          builtinTodos[ref as keyof typeof builtinTodos],
      });
    this.compiledGraphs.delete(fingerprint);
    this.compiledGraphs.set(fingerprint, graph);
    if (this.compiledGraphs.size > MAX_COMPILED_GRAPHS) {
      this.compiledGraphs.delete(this.compiledGraphs.keys().next().value!);
    }
    return graph;
  }

  private async resolveTurn(
    opts: RunOptions,
  ): Promise<{ agent: LangGraphAgent; cleaned: RunOptions }> {
    await this.warmup;
    const requestedModel = opts.configurable?.model;
    const explicitModel =
      typeof requestedModel === "string" && requestedModel.length > 0
        ? requestedModel
        : undefined;
    const existing = this.threadStore.get(opts.threadId);
    const requestedModelId = explicitModel ?? existing?.modelId ?? this.modelId;
    const { agent, modelId } = existing?.agentId
      ? await this.graphs!.rootAgentFor(
          existing.agentId,
          requestedModelId,
          this.todoTools(existing.background === true),
        )
      : { agent: await this.agentFor(requestedModelId), modelId: requestedModelId };
    const thread = this.threadStore.ensure({ threadId: opts.threadId, modelId });
    if (thread.modelId !== modelId) {
      this.threadStore.update(opts.threadId, { modelId });
    }
    const cleaned = { ...opts };
    if (opts.configurable) {
      // `model` selects the graph here and is not a valid LangGraph configurable key.
      const { model: _dropModel, ...rest } = opts.configurable;
      cleaned.configurable = rest;
    }
    return { agent, cleaned };
  }

  async listModelCatalog(refresh = false) {
    await this.warmup;
    return this.graphs!.listModelCatalog(refresh);
  }

  async listDecisionModels(refresh = false): Promise<ModelDescriptor[]> {
    await this.warmup;
    return this.graphs!.decisionModels(refresh);
  }

  async listProviders(): Promise<ProviderInfo[]> {
    await this.warmup;
    return this.graphs!.listProviders();
  }

  async providerFieldOptions(providerId: string, fieldKey: string) {
    await this.warmup;
    return this.graphs!.providerFieldOptions(providerId, fieldKey);
  }

  private selectDefaultModel(
    globalDefault = this.providerConfigs.getDefaultModel() ?? null,
    bestAvailable: string | null = null,
  ): string {
    return selectModel({
      conversationOverride: this.explicitModelId,
      globalDefault,
      bestAvailable: bestAvailable ?? LAST_RESORT_MODEL,
    });
  }

  /**
   * Automatic selection re-runs on every warm-up, so a catalog that is missing a
   * source would otherwise silently re-point scheduled runs at another model.
   * Only a complete catalog is allowed to change the remembered pick.
   */
  private async selectAutomaticModel(
    catalog: (remembered?: string) => Promise<AutomaticModelCatalog>,
    build: (qualified: string) => Promise<BaseChatModel>,
  ): Promise<{ modelId: string; model: BaseChatModel }> {
    const { ids, complete, keeping } = await catalog(
      this.providerConfigs.getAutomaticModel(),
    );
    if (keeping) {
      console.warn(
        `[model] model catalog is incomplete — keeping "${keeping}" as the automatic default`,
      );
    }
    const selected = await this.buildAutomaticModel(ids, build);
    if (complete) this.providerConfigs.setAutomaticModel(selected.modelId);
    return selected;
  }

  private async buildAutomaticModel(
    candidateIds: readonly string[],
    build: (qualified: string) => Promise<BaseChatModel>,
  ): Promise<{ modelId: string; model: BaseChatModel }> {
    const failures: string[] = [];
    for (const modelId of candidateIds) {
      try {
        return { modelId, model: await build(modelId) };
      } catch (err) {
        failures.push(`${modelId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const modelId = candidateIds[0] ?? LAST_RESORT_MODEL;
    if (failures.length > 0) {
      console.warn(`[model] automatic candidates unavailable (${failures.join("; ")})`);
    }
    return {
      modelId,
      model: new UnavailableChatModel(
        `Model "${modelId}" is not available. Configure an inference provider in Settings.`,
      ),
    };
  }

  private async buildConfiguredModel(
    modelId: string,
    build: (qualified: string) => Promise<BaseChatModel>,
  ): Promise<BaseChatModel> {
    return build(modelId).catch((err: unknown) => this.unavailableModel(modelId, err));
  }

  private unavailableModel(modelId: string, err: unknown): BaseChatModel {
    console.warn(
      `[model] "${modelId}" unavailable — configure its provider in Settings. (${err instanceof Error ? err.message : String(err)})`,
    );
    return new UnavailableChatModel(
      `Model "${modelId}" is not available. Configure an inference provider in Settings.`,
    );
  }

  /**
   * Single authority for the global default: validates a non-null selection,
   * re-points the live default, then persists it so `agentFor(undefined)`,
   * `/status`, and `/models` all agree without a restart.
   */
  async setDefaultModel(qualified: string | null): Promise<string> {
    await this.warmup;
    if (qualified !== null) {
      const check = await this.graphs!.validateModel(qualified);
      if (!check.available) {
        throw new ModelUnavailableError(qualified, check.reason, check.message);
      }
    }
    const configured = this.explicitModelId ?? qualified;
    const selected = configured
      ? {
          modelId: configured,
          model: await this.buildConfiguredModel(
            configured,
            (modelId) => this.graphs!.buildModel(modelId),
          ),
        }
      : await this.selectAutomaticModel(
          (remembered) => this.graphs!.automaticModels(remembered),
          (modelId) => this.graphs!.buildModel(modelId),
        );
    await this.graphs!.setDefaultModel(selected.modelId, selected.model);
    this.providerConfigs.setDefaultModel(qualified);
    this.modelId = selected.modelId;
    return this.modelId;
  }

  async configureProvider(providerId: string, config: ResolvedProviderConfig): Promise<void> {
    await this.warmup;
    await this.graphs!.configureProvider(providerId, expandMcpEnvVars(config));
    await this.syncProviderMcpEnv();
  }

  /** Forgets saved settings; environment credentials apply again, as after a restart. */
  async removeProviderConfig(providerId: string): Promise<void> {
    await this.warmup;
    this.providerConfigs.removeConfig(providerId);
    const provider = createBuiltinProvider(providerId);
    if (!provider) return;
    await this.graphs!.replaceProvider(provider);
    if (!this.explicitModelId && !this.providerConfigs.getDefaultModel()) {
      await this.setDefaultModel(null);
    }
    await this.syncProviderMcpEnv();
  }

  private async syncProviderMcpEnv(): Promise<void> {
    const nextMcpEnv = this.graphs!.providerProcessEnv();
    if (!sameStringRecord(this.providerMcpEnv, nextMcpEnv)) {
      this.providerMcpEnv = nextMcpEnv;
      await this.reloadMcpServers();
    }
  }

  async contextWindow(): Promise<number | undefined> {
    await this.warmup;
    return this.graphs!.contextWindow();
  }

  async agentFor(modelId?: string): Promise<LangGraphAgent> {
    await this.warmup;
    return this.graphs!.agentFor(modelId);
  }

  async reloadSettings(): Promise<void> {
    await this.warmup;
    await this.graphs!.reloadSettings();
  }

  private capabilityProjection(
    tools: Readonly<Record<string, unknown>>,
    catalog: ToolCatalog,
  ): CapabilityProjection {
    const mcpServers = new Map<string, McpDependencyState>();
    for (const [server, state] of this.mcpLifecycle) {
      if (state.status === "connected") {
        mcpServers.set(server, { status: "ready" });
      } else if (state.status === "loading" || state.status === "retrying") {
        mcpServers.set(server, {
          status: "loading",
          detail: state.detail ?? `${server} is still loading`,
        });
      } else {
        mcpServers.set(server, {
          status: "unavailable",
          detail:
            state.status === "disabled"
              ? `${server} is disabled`
              : state.detail ?? `${server} is unavailable`,
        });
      }
    }
    const skills: SkillCatalog = new Map(
      [...this.skillInventory].filter(([, skill]) => this.skillEnabled(skill)),
    );
    const enabledAgents: AgentCatalog = new Map(
      [...this.agentInventory].filter(([, agent]) => this.agentEnabled(agent)),
    );
    const claims = this.skillClaims();
    return {
      ...projectAgentReadiness(enabledAgents, {
        catalog,
        tools: new Set(Object.keys(tools)),
        mcpServers,
        builtins: new Set(BUILTIN_TOOL_REFS),
        skills: new Set(skills.keys()),
      }),
      skills,
      // A skill an agent mounts is that agent's; the orchestrator gets the rest.
      rootSkills: [...skills.keys()].filter((id) => !claims.has(id)),
    };
  }

  /**
   * Changes the live MCP tool set. Updates run one at a time and derive from the
   * set current when they start, so a stale snapshot cannot revive a crashed server.
   */
  private updateMcpCapabilities(
    update: McpCapabilityUpdate,
    forceRebuild = false,
  ): Promise<void> {
    const applied = this.mcpCapabilityApplies.then(() => {
      const next = update({ tools: this.mcpTools, catalog: this.mcpCatalog });
      return this.applyMcpCapabilities(next.tools, next.catalog, forceRebuild);
    });
    this.mcpCapabilityApplies = applied.catch(() => {});
    return applied;
  }

  /** Call through `updateMcpCapabilities`, which serializes it. */
  private async applyMcpCapabilities(
    tools: Record<string, unknown>,
    catalog: ToolCatalog,
    forceRebuild = false,
  ): Promise<void> {
    const projection = this.capabilityProjection(tools, catalog);
    const fingerprint = capabilityProjectionFingerprint(projection, catalog);
    if (forceRebuild || fingerprint !== this.appliedCapabilityProjection) {
      await this.graphs!.replaceCapabilities({
        skills: projection.skills,
        rootSkills: projection.rootSkills,
        agents: projection.ready,
        agentAvailability: projection.availability,
        tools,
        catalog,
      });
      this.appliedCapabilityProjection = fingerprint;
    }
    this.mcpTools = tools;
    this.mcpCatalog = catalog;
    if (this.pluginsImpl) {
      (this.pluginsImpl as { tools: Record<string, unknown> }).tools = tools;
      (this.pluginsImpl as { catalog: ToolCatalog }).catalog = catalog;
    }
  }

  private queueMcpCapabilities(pending: McpCapabilityUpdate): void {
    this.pendingMcpCapabilities = pending;
    if (this.mcpCapabilityDrainScheduled) return;
    this.mcpCapabilityDrainScheduled = true;
    const update = this.mcpCapabilityUpdates
      .catch(() => {})
      .then(async () => {
        while (this.pendingMcpCapabilities) {
          const next = this.pendingMcpCapabilities;
          this.pendingMcpCapabilities = undefined;
          await this.updateMcpCapabilities(next);
        }
      })
      .finally(() => {
        this.mcpCapabilityDrainScheduled = false;
        if (this.pendingMcpCapabilities) {
          this.queueMcpCapabilities(this.pendingMcpCapabilities);
        }
      });
    this.mcpCapabilityUpdates = update;
    void update.catch((err) => console.error("[mcp] incremental capability rebuild failed:", err));
  }

  private async flushMcpCapabilities(): Promise<void> {
    await this.mcpCapabilityUpdates;
    if (this.mcpCapabilityDrainScheduled) await this.mcpCapabilityUpdates;
  }

  async reloadSkills(): Promise<void> {
    await this.warmup;
    if (!this.skillsDir) return;
    const userSkills = await loadUserSkills(this.skillsDir, (m) => console.log(`[skills] ${m}`));
    const merged = mergeSkillCatalogs(
      mergeShippedSkills(this.builtinSkills ?? new Map(), this.pluginSkills ?? new Map()),
      userSkills,
      (m) => console.log(`[skills] ${m}`),
    );
    console.log(
      `[skills] reloaded ${userSkills.size} user skill(s); catalog now ${merged.size} total`,
    );
    const previousInventory = this.skillInventory;
    this.skillInventory = merged;
    try {
      // Skill files are captured when graphs are built, so force replacement even
      // when readiness and tool grants did not change.
      await this.updateMcpCapabilities(keepMcpCapabilities, true);
    } catch (error) {
      this.skillInventory = previousInventory;
      throw error;
    }
  }

  /** Moves tool grants out of user skills into agents, then reloads agents if any moved. */
  async adoptSkillToolGrants(): Promise<void> {
    await this.warmup;
    if (!this.skillsDir || !this.agentsDir) return;
    const moved = await migrateSkillToolGrants(this.skillsDir, this.agentsDir, (m) =>
      console.log(`[skills] ${m}`),
    );
    if (moved.length > 0) await this.reloadAgents();
  }

  async reloadAgents(): Promise<void> {
    await this.warmup;
    if (!this.agentsDir) return;
    const userAgents = await loadUserAgents(this.agentsDir, (m) => console.log(`[agents] ${m}`));
    const merged = mergeAgentCatalogs(this.pluginAgents ?? new Map(), userAgents, (m) =>
      console.log(`[agents] ${m}`),
    );
    const previousInventory = this.agentInventory;
    this.agentInventory = merged;
    try {
      // Prompts and models are captured when graphs are built.
      await this.updateMcpCapabilities(keepMcpCapabilities, true);
    } catch (error) {
      this.agentInventory = previousInventory;
      throw error;
    }
  }

  async setSkillEnabled(id: string, enabled: boolean): Promise<SkillInfo | undefined> {
    await this.warmup;
    const skill = this.skillInventory.get(id);
    if (!skill) return undefined;
    await this.setPreference(skillPreferenceKey(skill), enabled);
    return (await this.skillCatalog()).find((candidate) => candidate.id === id);
  }

  async setAgentEnabled(id: string, enabled: boolean): Promise<AgentInfo | undefined> {
    await this.warmup;
    const agent = this.agentInventory.get(id);
    if (!agent) return undefined;
    if (enabled) {
      const servers = new Map((await this.listMcpServers()).map((server) => [server.id, server]));
      const blockers: Array<{
        id: string;
        reason: "disabled" | "missing";
      }> = [];
      for (const serverId of agentMcpServerIds(agent)) {
        const server = servers.get(serverId);
        if (!server) blockers.push({ id: serverId, reason: "missing" });
        else if (!server.enabled) blockers.push({ id: serverId, reason: "disabled" });
      }
      if (blockers.length > 0) {
        throw new CapabilityDependencyError("dependency_disabled", blockers);
      }
    }
    await this.setPreference(agentPreferenceKey(agent), enabled);
    return (await this.agentCatalog()).find((candidate) => candidate.id === id);
  }

  private async setPreference(key: CapabilityPreferenceKey, enabled: boolean): Promise<void> {
    const previous = this.capabilityPreferences.get(key);
    this.capabilityPreferences.set(key, enabled);
    try {
      await this.updateMcpCapabilities(keepMcpCapabilities, true);
    } catch (error) {
      if (previous === undefined) this.capabilityPreferences.delete(key);
      else this.capabilityPreferences.set(key, previous);
      throw error;
    }
  }

  clearUserSkillPreference(id: string): void {
    this.capabilityPreferences.delete({ kind: "skill", source: "user", id });
  }

  clearUserAgentPreference(id: string): void {
    this.capabilityPreferences.delete({ kind: "agent", source: "user", id });
  }

  async mcpConfigFile(): Promise<string | false> {
    await this.warmup;
    return this.mcpConfigPath ?? false;
  }

  async listMcpServers(): Promise<McpServerListEntry[]> {
    await this.warmup;
    const catalog = this.mcpCatalog;
    const health = this.mcpHealth.snapshot();
    const pluginNameOf = (server: string): string | undefined =>
      this.pluginsImpl?.registry.mcpServers.get(server)?.pluginName;
    const userEntries = this.mcpConfigPath
      ? await loadUserMcpServers(this.mcpConfigPath, (f, e) =>
          console.warn(`[mcp] skipping ${f}: ${e instanceof Error ? e.message : String(e)}`),
        )
      : {};

    const out: McpServerListEntry[] = [];
    for (const [id, entry] of Object.entries(this.pluginMcpServers ?? {})) {
      if (id in userEntries) continue;
      const pluginName = pluginNameOf(id);
      const enabled =
        this.capabilityPreferences.get(mcpPreferenceKey(id, "plugin", pluginName)) ??
        entry.enabled !== false;
      out.push({
        id,
        source: "plugin",
        ...(pluginName ? { pluginName } : {}),
        entry: redactMcpEntry(entry),
        enabled,
        ...statusOf(catalog, id, this.mcpLifecycle, health),
        dependentAgents: this.dependentAgents(id),
      });
    }
    for (const [id, entry] of Object.entries(userEntries)) {
      const enabled =
        this.capabilityPreferences.get(mcpPreferenceKey(id, "user")) ??
        entry.enabled !== false;
      out.push({
        id,
        source: "user",
        entry: redactMcpEntry(entry),
        enabled,
        ...statusOf(catalog, id, this.mcpLifecycle, health),
        dependentAgents: this.dependentAgents(id),
      });
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  async userMcpServer(id: string): Promise<McpServerEntry | undefined> {
    await this.warmup;
    if (!this.mcpConfigPath) return undefined;
    const entries = await loadUserMcpServers(this.mcpConfigPath);
    return entries[id];
  }

  /** The server's catalogued tools, empty unless it is connected; `undefined` when the server is unknown. */
  async mcpServerTools(id: string): Promise<McpServerToolInfo[] | undefined> {
    await this.warmup;
    const known = (await this.listMcpServers()).some((server) => server.id === id);
    if (!known) return undefined;
    return (this.mcpCatalog[id] ?? [])
      .map((name) => {
        const description = this.mcpToolDescription(`mcp:${id}:${name}`);
        return description ? { name, description } : { name };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async setMcpServerEnabled(
    id: string,
    enabled: boolean,
  ): Promise<McpServerListEntry | undefined> {
    await this.warmup;
    const server = (await this.listMcpServers()).find((candidate) => candidate.id === id);
    if (!server) return undefined;
    if (!enabled) {
      const blockers = await this.mcpServerDisableBlockers(id);
      if (blockers.length > 0) {
        throw new CapabilityDependencyError("resource_in_use", blockers);
      }
    }

    const key = mcpPreferenceKey(id, server.source, server.pluginName);
    const previous = this.capabilityPreferences.get(key);
    this.capabilityPreferences.set(key, enabled);
    try {
      await this.reloadMcpServers();
    } catch (error) {
      if (previous === undefined) this.capabilityPreferences.delete(key);
      else this.capabilityPreferences.set(key, previous);
      await this.reloadMcpServers().catch(() => {});
      throw error;
    }
    return (await this.listMcpServers()).find((candidate) => candidate.id === id);
  }

  async reconnectMcpServer(id: string): Promise<McpServerListEntry | undefined> {
    const reconnect = this.mcpReloads.then(() => this.reconnectMcpServerOnce(id));
    this.mcpReloads = reconnect.then(
      () => {},
      () => {},
    );
    return reconnect;
  }

  async mcpServerDisableBlockers(
    id: string,
  ): Promise<Array<{ id: string; name: string }>> {
    await this.warmup;
    return this.dependentAgents(id)
      .filter((agent) => agent.enabled)
      .map((agent) => ({ id: agent.id, name: agent.name }));
  }

  clearUserMcpServerPreference(id: string): void {
    this.capabilityPreferences.delete({ kind: "mcp", source: "user", id });
  }

  mcpHealthSnapshot(): Record<string, import("./mcp-health-monitor.js").McpServerHealth> {
    return this.mcpHealth.snapshot();
  }

  private recordMcpStatus(event: McpConnectionEvent): void {
    const detail = event.detail ? redactDiagnosticText(event.detail) : undefined;
    this.mcpLifecycle.set(event.server, {
      status: event.status,
      toolCount: event.toolCount ?? 0,
      ...(detail ? { detail } : {}),
    });
    const context = {
      event: `mcp.${event.status}`,
      mcpServer: event.server,
      status: event.status,
      attempt: event.attempt,
      toolCount: event.toolCount,
      detail,
    };
    if (event.status === "error") mcpLog.error("MCP server connection failed", undefined, context);
    else if (event.status === "retrying") mcpLog.warn("Retrying MCP server connection", context);
    else mcpLog.info(`MCP server ${event.status}`, context);
    if (event.status === "error" && this.graphs) {
      this.queueMcpCapabilities(this.pendingMcpCapabilities ?? keepMcpCapabilities);
    }
  }

  private beginMcpReload(
    servers: Readonly<Record<string, McpServerEntry>>,
  ): Map<string, McpLifecycleState> {
    const previous = new Map(this.mcpLifecycle);
    this.mcpLifecycle.clear();
    for (const [server, entry] of Object.entries(servers)) {
      this.mcpLifecycle.set(server, {
        status: entry.enabled === false ? "disabled" : "loading",
        toolCount: 0,
      });
    }
    return previous;
  }

  private restoreMcpLifecycle(previous: ReadonlyMap<string, McpLifecycleState>): void {
    this.mcpLifecycle.clear();
    for (const [server, state] of previous) this.mcpLifecycle.set(server, state);
  }

  private async armMcpHealth(): Promise<void> {
    const client = this.mcpClient as McpClientLike | undefined;
    if (!client) return;
    await this.mcpHealth.arm(client, this.mcpCatalog, (server) =>
      this.handleMcpCrash(server),
    );
  }

  private handleMcpCrash(server: string): void {
    const crashed = this.mcpHealth.snapshot()[server];
    this.mcpLifecycle.set(server, {
      status: "crashed",
      toolCount: 0,
      crashedAt: crashed?.crashedAt ?? new Date().toISOString(),
      detail: crashed?.detail ?? "connection closed unexpectedly",
    });
    console.error(
      `[mcp] server "${server}" crashed — invalidating ${this.mcpCatalog[server]?.length ?? 0} tool(s); ` +
        "scheduling reconnect",
    );
    void this.updateMcpCapabilities((current) => withMcpServer(current, server)).catch((err) => {
      console.error(`[mcp] failed to rebuild tools after "${server}" crash:`, err);
    });
    this.scheduleMcpRecovery(server);
  }

  private scheduleMcpRecovery(server: string): void {
    if (this.closing || this.mcpRecoveryTimers.has(server)) return;
    const timer = setTimeout(() => {
      this.mcpRecoveryTimers.delete(server);
      if (this.closing) return;
      void this.reconnectMcpServer(server).catch((err) => {
        console.error(`[mcp] automatic recovery after "${server}" crash failed:`, err);
      });
    }, 1_000);
    timer.unref?.();
    this.mcpRecoveryTimers.set(server, timer);
  }

  private retireMcpClient(client: McpClientPool | undefined): void {
    if (!client || client === this.mcpClient) return;
    const retirement = this.runs.whenIdle().then(() => client.close());
    this.mcpRetirements.add(retirement);
    void retirement
      .catch((err) => console.error("[mcp] failed to retire replaced client:", err))
      .finally(() => this.mcpRetirements.delete(retirement));
  }

  private async loadUserMcpEntries(): Promise<Record<string, McpServerEntry>> {
    // Resolve environment references only for the live connection, never on disk.
    return this.mcpConfigPath
      ? expandMcpEnvVars(
          await loadUserMcpServers(this.mcpConfigPath, (f, e) =>
            console.warn(`[mcp] skipping ${f}: ${e instanceof Error ? e.message : String(e)}`),
          ),
        )
      : {};
  }

  private async reconnectMcpServerOnce(
    id: string,
  ): Promise<McpServerListEntry | undefined> {
    await this.warmup;
    const userEntries = await this.loadUserMcpEntries();
    const merged = this.effectiveMcpEntries(
      this.pluginMcpServers ?? {},
      userEntries,
    );
    const entry = merged[id];
    if (!entry) return undefined;
    if (entry.enabled === false) {
      return (await this.listMcpServers()).find((server) => server.id === id);
    }

    const previousLifecycle = this.mcpLifecycle.get(id);
    this.mcpLifecycle.set(id, { status: "loading", toolCount: 0 });

    const result = await connectMcpServers(
      { [id]: entry },
      process.env.PIZZA_MCP_NODE_PATH ?? undefined,
      (m) => console.log(`[mcp] ${m}`),
      "pipe",
      this.providerMcpEnv,
      {
        electronRunAsNode: mcpElectronRunAsNode(),
        connectionTimeoutMs: positiveInt(
          process.env.PIZZA_MCP_CONNECTION_TIMEOUT_MS,
          20_000,
        ),
        onStatus: (event) => this.recordMcpStatus(event),
      },
    );
    const connectedTools = result.catalog[id];
    if (!result.client || !connectedTools) {
      return (await this.listMcpServers()).find((server) => server.id === id);
    }

    const existingPool = this.mcpClient;
    let activePool: McpClientPool;
    let displaced: McpClientPool | undefined;
    if (existingPool) {
      displaced = existingPool.replaceServer(id, result.client);
      activePool = existingPool;
    } else {
      activePool = result.client;
      this.mcpClient = activePool;
    }

    let previous: McpCapabilities | undefined;
    try {
      await this.updateMcpCapabilities((current) => {
        previous = current;
        return withMcpServer(current, id, result);
      });
      await this.mcpHealth.armServer(
        activePool as McpClientLike,
        id,
        connectedTools,
        (server) => this.handleMcpCrash(server),
      );
      this.retireMcpClient(displaced);
    } catch (error) {
      let failedReplacement: McpClientPool | undefined;
      if (existingPool) {
        failedReplacement = existingPool.replaceServer(id, displaced);
      } else {
        this.mcpClient = undefined;
        failedReplacement = activePool;
      }
      await failedReplacement?.close().catch(() => {});
      if (previousLifecycle) this.mcpLifecycle.set(id, previousLifecycle);
      else this.mcpLifecycle.delete(id);
      await this.updateMcpCapabilities((current) => withMcpServer(current, id, previous)).catch(
        () => {},
      );
      throw error;
    }

    return (await this.listMcpServers()).find((server) => server.id === id);
  }

  private effectiveMcpEntries(
    pluginEntries: Readonly<Record<string, McpServerEntry>>,
    userEntries: Readonly<Record<string, McpServerEntry>>,
    plugins: LoadedPlugins | undefined = this.pluginsImpl,
  ): Record<string, McpServerEntry> {
    const effective: Record<string, McpServerEntry> = {};
    for (const [id, entry] of Object.entries(pluginEntries)) {
      const pluginName = plugins?.registry.mcpServers.get(id)?.pluginName;
      const enabled =
        this.capabilityPreferences.get(mcpPreferenceKey(id, "plugin", pluginName)) ??
        entry.enabled !== false;
      effective[id] = { ...entry, enabled };
    }
    for (const [id, entry] of Object.entries(userEntries)) {
      const enabled =
        this.capabilityPreferences.get(mcpPreferenceKey(id, "user")) ??
        entry.enabled !== false;
      effective[id] = { ...entry, enabled };
    }
    return effective;
  }

  /**
   * The live-reload seam: fence the lifecycle map, disarm health, connect the
   * merged server set, hand the fresh pool to `apply` for the runtime swap, then
   * re-arm and retire the old client only once no run holds it. On any failure the
   * new client is closed and the prior lifecycle snapshot is restored.
   */
  private async connectAndSwap(
    merged: Record<string, McpServerEntry>,
    apply: (result: McpConnectResult) => Promise<void>,
  ): Promise<void> {
    const previousLifecycle = this.beginMcpReload(merged);
    let previous: McpCapabilities = { tools: this.mcpTools, catalog: this.mcpCatalog };
    this.mcpHealth.disarm();
    const previousClient = this.mcpClient;
    let replacementClient: McpClientPool | undefined;
    try {
      // Normal turns continue against a graph containing dependency-free skills.
      await this.updateMcpCapabilities((current) => {
        previous = current;
        return { tools: {}, catalog: {} };
      });
      const result = await connectMcpServers(
        merged,
        process.env.PIZZA_MCP_NODE_PATH ?? undefined,
        (m) => console.log(`[mcp] ${m}`),
        "pipe",
        this.providerMcpEnv,
        {
          electronRunAsNode: mcpElectronRunAsNode(),
          concurrency: positiveInt(process.env.PIZZA_MCP_STARTUP_CONCURRENCY, 3),
          connectionTimeoutMs: positiveInt(
            process.env.PIZZA_MCP_CONNECTION_TIMEOUT_MS,
            20_000,
          ),
          onStatus: (event) => this.recordMcpStatus(event),
          onProgress: ({ tools, catalog }) => {
            this.queueMcpCapabilities(() => ({ tools, catalog }));
          },
        },
      );
      replacementClient = result.client;
      await this.flushMcpCapabilities();
      await apply(result);
      this.mcpClient = result.client;
      await this.armMcpHealth();
      this.retireMcpClient(previousClient);
    } catch (err) {
      await replacementClient?.close().catch(() => {});
      this.mcpClient = previousClient;
      this.restoreMcpLifecycle(previousLifecycle);
      await this.updateMcpCapabilities(() => previous).catch(() => {});
      await this.armMcpHealth();
      throw err;
    }
  }

  async reloadPlugins(
    reason: PluginMaterializerReason = "manual",
  ): Promise<void> {
    const reload = this.mcpReloads.then(() => this.reloadPluginsOnce(reason));
    this.mcpReloads = reload.catch(() => {});
    return reload;
  }

  private async reloadPluginsOnce(
    reason: PluginMaterializerReason,
  ): Promise<void> {
    await this.warmup;
    if (!this.pluginDirs) return;
    const userEntries = await this.loadUserMcpEntries();
    const next = await loadPlugins({
      pluginsDir: this.pluginDirs,
      hostContract: PLUGIN_HOST_CONTRACT,
      extraMcpServers: userEntries,
      ...(this.providerMcpEnv ? { extraEnv: this.providerMcpEnv } : {}),
      log: (m) => console.log(`[plugins] ${m}`),
      mcpStderr: "pipe",
      connectMcp: false,
      ...(this.pluginMaterializationsDir
        ? { materializationCacheDir: this.pluginMaterializationsDir }
        : {}),
      materializationReason: reason,
    });
    const nextPluginEntries = mcpEntriesFromRegistry(next.registry);
    const mergedEntries = this.effectiveMcpEntries(nextPluginEntries, userEntries, next);

    await this.connectAndSwap(mergedEntries, async ({ tools, catalog }) => {
      (next as { tools: Record<string, unknown> }).tools = tools;
      (next as { catalog: ToolCatalog }).catalog = catalog;

      const userSkills = this.skillsDir
        ? await loadUserSkills(this.skillsDir, (m) => console.log(`[skills] ${m}`))
        : new Map();
      const shippedSkills = mergeShippedSkills(this.builtinSkills ?? new Map(), next.skills);
      const skills = mergeSkillCatalogs(shippedSkills, userSkills, (m) =>
        console.log(`[skills] ${m}`),
      );
      const userAgents = this.agentsDir
        ? await loadUserAgents(this.agentsDir, (m) => console.log(`[agents] ${m}`))
        : new Map();
      const agents = mergeAgentCatalogs(next.agents, userAgents, (m) =>
        console.log(`[agents] ${m}`),
      );
      const previousSkills = this.skillInventory;
      const previousAgents = this.agentInventory;
      this.skillInventory = skills;
      this.agentInventory = agents;
      try {
        await this.updateMcpCapabilities(() => ({ tools, catalog }), true);
        this.pluginsImpl = next;
        this.pluginMcpServers = nextPluginEntries;
        this.pluginSkills = next.skills;
        this.pluginAgents = next.agents;
      } catch (error) {
        this.skillInventory = previousSkills;
        this.agentInventory = previousAgents;
        throw error;
      }
      console.log(
        `[plugins] runtime reload complete: ${next.pluginReports.filter((plugin) => plugin.status === "loaded").length} plugin(s), ${Object.keys(catalog).length} MCP server(s) connected`,
      );
    });
  }

  /** Writable install directory, or false when plugins are disabled or data is in-memory. */
  async pluginsInstallDirectory(): Promise<string | false> {
    await this.warmup;
    return this.pluginsInstallDir ?? false;
  }

  /** A plugin is user-managed only if it was installed into the writable install dir. */
  async pluginIsInstalled(name: string): Promise<boolean> {
    const dir = await this.pluginsInstallDirectory();
    if (!dir || !pluginNameSchema.safeParse(name).success) return false;
    const entries = await readdir(join(dir, name)).catch(() => null);
    return entries !== null && entries.includes(".claude-plugin");
  }

  /** Writes the parsed bundle under the install dir, then reloads so it is live without a restart. */
  async installPlugin(plugin: ImportedPlugin): Promise<void> {
    const installDir = await this.pluginsInstallDirectory();
    if (!installDir) throw new Error("plugins_disabled");
    const dir = join(installDir, plugin.name);
    await mkdir(installDir, { recursive: true });
    await mkdir(dir, { recursive: false });
    try {
      for (const file of plugin.files) {
        const destination = resolve(dir, file.path);
        if (!destination.startsWith(`${resolve(dir)}${sep}`)) {
          throw new Error(`unsafe bundle path "${file.path}"`);
        }
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, file.content);
      }
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    try {
      await this.reloadPlugins("install");
      const materialization = this.pluginsImpl?.materializations[plugin.name];
      if (materialization?.state === "error") {
        throw new Error(
          materialization.detail
            ? `Plugin materialization failed: ${materialization.detail}`
            : "Plugin materialization failed",
        );
      }
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      await this.removePluginMaterialization(plugin.name);
      await this.reloadPlugins("manual").catch(() => {});
      throw error;
    }
  }

  /**
   * Removes a user-installed plugin and reloads. Shipped/external plugins are not
   * removable here.
   *
   * Windows locks a running child's cwd and any `.node` it has loaded, so the
   * plugin's MCP servers must exit before its directory can go — and the
   * directory itself cannot be renamed aside while a server's cwd sits in it.
   * Dropping the manifest first is what makes the reload stop those servers; the
   * delete then only has to outlast the brief post-exit handle window.
   *
   * A symlinked plugin is the user's own folder: only the link goes, and the
   * reload after unlinking is what stops its servers.
   */
  async deletePlugin(name: string): Promise<boolean> {
    const installDir = await this.pluginsInstallDirectory();
    if (!installDir || !(await this.pluginIsInstalled(name))) return false;
    const dir = join(installDir, name);
    const linked = (await lstat(dir)).isSymbolicLink();
    if (linked) await unlink(dir);
    else await rm(join(dir, ".claude-plugin"), { recursive: true, force: true });
    try {
      await this.reloadPlugins("manual");
    } finally {
      if (!linked) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await this.removePluginMaterialization(name);
      this.capabilityPreferences.deleteSource(`plugin:${name}`);
    }
    return true;
  }

  private async removePluginMaterialization(name: string): Promise<void> {
    if (!this.pluginMaterializationsDir) return;
    await rm(join(this.pluginMaterializationsDir, name), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }

  async reloadMcpServers(): Promise<void> {
    const reload = this.mcpReloads.then(() => this.reloadMcpServersOnce());
    this.mcpReloads = reload.catch(() => {});
    return reload;
  }

  private async reloadMcpServersOnce(): Promise<void> {
    await this.warmup;
    const userEntries = await this.loadUserMcpEntries();
    const merged = this.effectiveMcpEntries(
      this.pluginMcpServers ?? {},
      userEntries,
    );

    await this.connectAndSwap(merged, async ({ tools, catalog }) => {
      await this.updateMcpCapabilities(() => ({ tools, catalog }));
      console.log(
        `[mcp] reloaded ${Object.keys(userEntries).length} user server(s); catalog now ${Object.keys(catalog).length} connected`,
      );
    });
  }

  static async create(opts: AgentHostOptions): Promise<AgentHost> {
    const host = AgentHost.createPhased(opts);
    await host.whenReady();
    await host.whenInitialMcpSettled();
    return host;
  }

  static createPhased(opts: AgentHostOptions): AgentHost {
    const explicitModelId = opts.modelId;
    const shippedPluginsDir = opts.pluginsDir === false ? false : opts.pluginsDir ?? resolvePluginsDir();
    const builtinSkillsDir = opts.pluginsDir === false ? false : resolveBuiltinSkillsDir();
    const dataRootIsMemory =
      opts.dataRoot === ":memory:" || opts.dataRoot.startsWith("file::memory:");
    const pluginsDir: string | string[] | false =
      shippedPluginsDir === false
        ? false
        : dataRootIsMemory
          ? shippedPluginsDir
          : [
              ...new Set([
                shippedPluginsDir,
                resolveLayout(opts.dataRoot).pluginsDir,
                ...(opts.pluginsDir === undefined ? resolveExternalPluginsDirs() : []),
              ]),
            ];

    const skillsDir =
      opts.pluginsDir === false || dataRootIsMemory ? false : resolveSkillsDir(opts.dataRoot);
    const agentsDir =
      opts.pluginsDir === false || dataRootIsMemory ? false : resolveAgentsDir(opts.dataRoot);

    const memoriesDir = resolveMemoriesDir(opts.dataRoot);
    const agentMemoryDir = resolveAgentMemoryDir(opts.dataRoot);

    const mcpConfigPath = resolveMcpConfig(opts.dataRoot);
    const pluginMaterializationsDir =
      pluginsDir === false || dataRootIsMemory
        ? false
        : resolveLayout(opts.dataRoot).pluginMaterializationsDir;

    let persistence!: Persistence;
    const warm = async (host: AgentHost): Promise<GraphManager> => {
      persistence = await openPersistence({ root: opts.dataRoot });
      const registry = new ModelRegistry();
      await registerBuiltinProviders(registry, host.providerConfigs);
      host.providerMcpEnv = registry.collectProcessEnv();
      const configured = host.explicitModelId ?? host.providerConfigs.getDefaultModel();
      const selected = configured
        ? {
            modelId: configured,
            model: await host.buildConfiguredModel(
              configured,
              (modelId) => registry.buildModel(modelId),
            ),
          }
        : await host.selectAutomaticModel(
            (remembered) => automaticModelCatalog(registry, remembered),
            (modelId) => registry.buildModel(modelId),
          );
      host.modelId = selected.modelId;
      const model = selected.model;

      const userMcpServers = mcpConfigPath
        ? expandMcpEnvVars(
            await loadUserMcpServers(mcpConfigPath, (f, e) =>
              console.warn(`[mcp] skipping ${f}: ${e instanceof Error ? e.message : String(e)}`),
            ),
          )
        : {};

      const plugins = pluginsDir
        ? await loadPlugins({
            pluginsDir,
            hostContract: PLUGIN_HOST_CONTRACT,
            extraMcpServers: userMcpServers,
            extraEnv: host.providerMcpEnv,
            log: (m) => console.log(`[plugins] ${m}`),
            mcpStderr: "pipe",
            onMcpStatus: (event) => host.recordMcpStatus(event),
            connectMcp: false,
            ...(pluginMaterializationsDir
              ? { materializationCacheDir: pluginMaterializationsDir }
              : {}),
            materializationReason: "startup",
          }).catch((err) => {
            // Plugin failure degrades to no plugin tools so core setup remains usable.
            console.error("[plugins] load failed:", err);
            return undefined;
          })
        : undefined;
      if (plugins) host.pluginsImpl = plugins;
      const pluginMcpServers = plugins ? mcpEntriesFromRegistry(plugins.registry) : {};

      const builtinSkills = builtinSkillsDir
        ? await loadBuiltinSkills(builtinSkillsDir, (m) => console.log(`[skills] ${m}`))
        : new Map();
      const pluginSkills = plugins?.skills ?? new Map();
      if (skillsDir && agentsDir) {
        await migrateSkillToolGrants(skillsDir, agentsDir, (m) => console.log(`[skills] ${m}`));
      }
      await host.graphRegistry.migrateParallelMerges((m) => console.log(`[graphs] ${m}`));
      const userSkills = skillsDir ? await loadUserSkills(skillsDir, (m) => console.log(`[skills] ${m}`)) : new Map();
      const shippedSkills = mergeShippedSkills(builtinSkills, pluginSkills);
      // User-authored skills intentionally override shipped skills with the same id.
      const skills = mergeSkillCatalogs(shippedSkills, userSkills, (m) => console.log(`[skills] ${m}`));
      if (skills.size > 0) {
        console.log(
          `[skills] catalog: ${skills.size} skill(s) ` +
          `(${userSkills.size} user, ${builtinSkills.size} builtin, ${pluginSkills.size} plugin)`,
        );
      }

      const pluginAgents = plugins?.agents ?? new Map();
      const userAgents = agentsDir
        ? await loadUserAgents(agentsDir, (m) => console.log(`[agents] ${m}`))
        : new Map();
      const agents = mergeAgentCatalogs(pluginAgents, userAgents, (m) => console.log(`[agents] ${m}`));

      // MCP-backed capabilities arrive incrementally after the core graph is ready.
      const tools: Record<string, unknown> = {};
      const catalog: ToolCatalog = {};
      if (memoriesDir && host.settings.get().enableMemories) {
        await mkdir(memoriesDir, { recursive: true }).catch(() => {});
      }

      host.skillsDir = skillsDir;
      host.memoriesDir = memoriesDir;
      host.agentMemoryDir = agentMemoryDir;
      host.mcpConfigPath = mcpConfigPath;
      host.builtinSkills = builtinSkills;
      host.pluginSkills = pluginSkills;
      host.skillInventory = skills;
      host.agentsDir = agentsDir;
      host.pluginAgents = pluginAgents;
      host.agentInventory = agents;
      host.pluginMcpServers = pluginMcpServers;
      host.pluginDirs = pluginsDir;
      host.pluginsInstallDir =
        pluginsDir === false || dataRootIsMemory ? false : resolveLayout(opts.dataRoot).pluginsDir;
      host.pluginMaterializationsDir =
        pluginMaterializationsDir;
      const effectiveMcpServers = host.effectiveMcpEntries(
        pluginMcpServers,
        userMcpServers,
        plugins,
      );
      host.beginMcpReload(effectiveMcpServers);
      const projection = host.capabilityProjection(tools, catalog);
      host.appliedCapabilityProjection = capabilityProjectionFingerprint(projection, catalog);
      host.mcpTools = tools;
      host.mcpCatalog = catalog;
      const dependencies: RuntimeDeps = {
        checkpointer: persistence.checkpointer,
        store: persistence.store,
        // Surface runtime warnings (disabled agents, skipped tool refs) that are
        // otherwise dropped when no logger is wired.
        logger: {
          info: (m, ...a) => console.log(`[runtime] ${m}`, ...a),
          warn: (m, ...a) => console.warn(`[runtime] ${m}`, ...a),
          error: (m, ...a) => console.error(`[runtime] ${m}`, ...a),
          debug: () => {},
        },
        ...(agentMemoryDir ? { agentMemoryDir } : {}),
        ...(memoriesDir ? { memoriesDir } : {}),
        ...(memoriesDir || agentMemoryDir
          ? { memoryEnabled: () => host.settings.get().enableMemories }
          : {}),
        localFolders: () => host.localFolders.list(),
        todos: host.todoService,
        ...(host.attachments ? { attachmentResolver: host.attachments.resolver } : {}),
        ...(host.evidence ? { evidenceRecorder: host.evidence.recorder } : {}),
        ...(Object.keys(tools).length > 0 ? { tools } : {}),
        ...(Object.keys(catalog).length > 0 ? { catalog } : {}),
        ...(projection.skills.size > 0 ? { skills: projection.skills } : {}),
        ...(projection.rootSkills.length > 0 ? { rootSkills: projection.rootSkills } : {}),
        ...(projection.ready.size > 0 ? { agents: projection.ready } : {}),
        agentAvailability: projection.availability,
      };
      const graphs = new GraphManager({
        modelId: host.modelId,
        models: registry,
        dependencies,
        buildFallbackModel: (modelId, error) => host.unavailableModel(modelId, error),
        getPersonaAddendum: () => host.settings.get().customPromptAddendum,
        getMaxToolCalls: () => host.settings.get().maxToolCalls,
        getMaxSubagentToolCalls: () => host.settings.get().maxSubagentToolCalls,
      });
      await graphs.initialize(model);
      return graphs;
    };

    // Construction returns before persistence opens; this proxy resolves to the
    // warmup-owned handles once run entrypoints have awaited readiness.
    const lazyPersistence: Persistence = {
      get checkpointer() {
        return persistence?.checkpointer;
      },
      get store() {
        return persistence?.store;
      },
      close: () => persistence?.close(),
    } as unknown as Persistence;

    const isMemory = opts.dataRoot === ":memory:" || opts.dataRoot.startsWith("file::memory:");
    const appDbPath = isMemory ? ":memory:" : resolveLayout(opts.dataRoot).appDb;
    const attachmentsDir = isMemory ? false : resolveLayout(opts.dataRoot).attachmentsDir;
    const evidenceDir = isMemory ? false : resolveLayout(opts.dataRoot).evidenceDir;

    return new AgentHost(
      lazyPersistence,
      opts.dataRoot,
      explicitModelId,
      appDbPath,
      attachmentsDir,
      evidenceDir,
      warm,
      opts.pushSend,
      dataRootIsMemory
        ? undefined
        : {
            backupsDir: resolveLayout(opts.dataRoot).backupsDir,
            directories: {
              ...(skillsDir ? { skills: skillsDir } : {}),
              ...(agentsDir ? { agents: agentsDir } : {}),
            },
          },
    );
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const timer of this.mcpRecoveryTimers.values()) clearTimeout(timer);
    this.mcpRecoveryTimers.clear();
    this.triggerService.stop();
    clearInterval(this.followUpTimer);
    // Warmup may still be opening persistence or spawning MCP children.
    await this.warmup.catch(() => {});
    // Refuse new runs, abort in-flight ones, and drain them; run-end side effects
    // fire through the still-subscribed onEnd listener before we detach it.
    await this.runs.shutdown();
    this.runStartUnsub();
    this.runEndUnsub();
    // Run-end and pending-delete maintenance write through the app stores, so let
    // them settle before any store closes.
    await this.drainMaintenance();
    await this.pushNotifications.stop();
    await this.mcpReloads.catch(() => {});
    await Promise.allSettled(this.mcpRetirements);
    // Disarm before closing transports because their onclose hooks also fire here.
    this.mcpHealth.disarm();
    await this.mcpCapabilityUpdates.catch(() => {});
    await this.mcpCapabilityApplies;
    await this.mcpClient?.close().catch(() => {});
    this.persistence.close();
    // The app SQLite handle closes last so no drained write lands on a closed DB.
    this.appDb.close();
  }
}
