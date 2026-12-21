/**
 * Hosts upstream's code-interpreter middleware with its QuickJS guest moved onto
 * a worker thread. Upstream stays authoritative for the eval tool's schema, the
 * prompts it injects and its result formatting; this file owns only the thread
 * boundary and the bridged calls that have to come back across it.
 */
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { BaseMessage } from "@langchain/core/messages";
import { tool, type ToolRunnableConfig } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { isCommand } from "@langchain/langgraph";
import { SUBAGENT_RESPONSE_FORMAT_CONFIG_KEY } from "deepagents";
import type { EvalWorkerData, HostToWorker, WorkerToHost } from "./eval-worker-protocol.js";
import { asResponseFormat } from "./structured-response-middleware.js";
import { NO_ASK_USER_CONFIG_KEY } from "./ask-user.js";
import { Watchdog } from "./sandbox-watchdog.js";

export interface SandboxOptions {
  ptc: string[];
  maxResultChars: number;
  executionTimeoutMs: number;
  subagents: boolean;
  maxSubagentConcurrency: number;
  /** Subagents whose tools pause for approval; task() refuses them, since a pause can't suspend guest code. `ask_user` is withheld instead. */
  approvalGatedSubagents?: readonly string[];
}

/**
 * Grace past the guest deadline before a silent worker counts as wedged. The
 * deadline charges only guest execution, so the watchdog stops while a bridged
 * host call is outstanding; a host call that never settles is bounded only by
 * the run's abort signal, as the same tool called outside the sandbox would be.
 */
const WORKER_RESPONSE_GRACE_MS = 10_000;

/**
 * Spawning the worker and loading QuickJS sit outside the eval deadline, so a
 * busy host can't make them look like a hung guest; this bounds a worker that
 * never comes up at all.
 */
const WORKER_STARTUP_TIMEOUT_MS = 60_000;

/**
 * An invocation that never reaches `afterAgent` (failed, or paused on approval)
 * must not pin its worker. Measured from the last eval, so a longer gap between
 * evals in one invocation also resets the guest's globals.
 */
const SESSION_IDLE_MS = 10 * 60_000;

/**
 * Under tsx and vitest this module is still TypeScript, so the worker beside it
 * is too and needs the same loader; the packaged server is one esbuild bundle
 * whose sibling worker entry is emitted as plain JS.
 */
const FROM_SOURCE = import.meta.url.endsWith(".ts");
const WORKER_ENTRY = new URL(
  FROM_SOURCE ? "./eval-worker.ts" : "./eval-worker.js",
  import.meta.url,
);
const WORKER_EXEC_ARGV = FROM_SOURCE ? ["--import", "tsx"] : [];

interface ToolLike {
  name: string;
  invoke: (args: Record<string, unknown>, config?: RunnableConfig) => Promise<unknown>;
}

/**
 * Reduce a `Command` / message envelope to the content inside it. The guest
 * needs the content rather than the envelope, and an envelope cannot cross
 * `postMessage`; the worker still turns this into the final text, so the
 * guest-facing formatting stays upstream's.
 */
function unwrapToolEnvelope(value: unknown): unknown {
  if (typeof value === "string") return value;
  if (isCommand(value)) {
    const inner = commandContent(value);
    return inner === value ? value : unwrapToolEnvelope(inner);
  }
  if (BaseMessage.isInstance(value)) return unwrapToolEnvelope(value.content);
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i--) {
      const entry = value[i];
      if (BaseMessage.isInstance(entry)) return unwrapToolEnvelope(entry.content);
      if (isCommand(entry)) {
        const inner = commandContent(entry);
        if (inner !== entry) return unwrapToolEnvelope(inner);
      }
    }
  }
  return value;
}

function commandContent(command: { update?: unknown }): unknown {
  const update = command.update;
  const messages =
    update !== null && typeof update === "object"
      ? (update as { messages?: unknown }).messages
      : undefined;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (BaseMessage.isInstance(message) && message.content != null) return message.content;
    }
  }
  return command;
}

interface SandboxSession {
  worker: Worker;
  /** Fixed at start: the guest's `tools.*` namespace is generated from these. */
  ptcTools: ToolLike[];
  taskTool: ToolLike | null;
  /** Refreshed per eval: a bridged call must run under the calling run's config. */
  config: RunnableConfig;
  pendingEvals: Map<number, { resolve: (text: string) => void; reject: (error: Error) => void }>;
  idleTimer?: ReturnType<typeof setTimeout>;
  hostCallsInFlight: number;
  watchdog?: Watchdog | undefined;
  /** Set on the worker's `ready`; the eval watchdog runs only after it. */
  ready: boolean;
  startupTimer?: ReturnType<typeof setTimeout>;
}

interface SessionConfigurable {
  thread_id?: string;
  checkpoint_ns?: string;
}

export async function createWorkerCodeInterpreterMiddleware(
  options: SandboxOptions,
  {
    workerGraceMs = WORKER_RESPONSE_GRACE_MS,
    workerStartupTimeoutMs = WORKER_STARTUP_TIMEOUT_MS,
    workerExecArgv = [],
  }: { workerGraceMs?: number; workerStartupTimeoutMs?: number; workerExecArgv?: string[] } = {},
): Promise<unknown> {
  const {
    createCodeInterpreterMiddleware,
    validateResponseSchema,
    DEFAULT_MAX_PTC_CALLS,
    DEFAULT_MEMORY_LIMIT,
    DEFAULT_MAX_STACK_SIZE,
  } = await import("@langchain/quickjs");

  const { approvalGatedSubagents = [], ...upstreamOptions } = options;
  const gatedSubagents = new Set(approvalGatedSubagents);
  const upstream = createCodeInterpreterMiddleware(upstreamOptions);
  const template = upstream.tools?.[0];
  if (upstream.tools?.length !== 1 || template === undefined) {
    throw new Error(
      "@langchain/quickjs no longer contributes exactly one tool; the worker-hosted " +
        "sandbox wraps that tool and must be revisited.",
    );
  }

  const middlewareId = randomUUID();
  const sessions = new Map<string, SandboxSession>();
  /**
   * Evals in one session run one at a time: a bridged call carries no trace of
   * which eval issued it, so it can only run under the config of the one eval
   * in flight — and one model turn can emit several evals at once.
   */
  const evalQueues = new Map<string, Promise<unknown>>();
  let ptcTools: ToolLike[] = [];
  let taskTool: ToolLike | null = null;
  let nextEvalId = 0;

  /**
   * One session per agent invocation. An eval call's `checkpoint_ns` ends in its
   * own `tools:<id>` segment and `afterAgent`'s in its own node segment, so the
   * prefix before the last segment is the invocation both share — and LangGraph
   * keeps it distinct across concurrent invocations of the same subagent.
   */
  function sessionKey(configurable: SessionConfigurable | undefined): string {
    const ns = configurable?.checkpoint_ns ?? "";
    const invocation = ns.includes("|") ? ns.slice(0, ns.lastIndexOf("|")) : "";
    return `${configurable?.thread_id ?? "__default__"}:${invocation}:${middlewareId}`;
  }

  function disposeSession(key: string, reason?: Error): void {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    clearTimeout(session.idleTimer);
    clearTimeout(session.startupTimer);
    for (const waiter of session.pendingEvals.values()) {
      waiter.reject(reason ?? new Error("the sandbox worker was shut down"));
    }
    session.pendingEvals.clear();
    void session.worker.terminate();
  }

  async function settleHostCall(
    session: SandboxSession,
    message: Extract<WorkerToHost, { kind: "tool-call" | "task-call" }>,
  ): Promise<void> {
    session.hostCallsInFlight++;
    session.watchdog?.pause();
    const reply = (payload: HostToWorker) => {
      if (--session.hostCallsInFlight === 0) session.watchdog?.resume();
      try {
        session.worker.postMessage(payload);
      } catch (error) {
        // Structured clone rejected the value; the guest still needs an answer.
        session.worker.postMessage({
          kind: "settle",
          id: message.id,
          error: error instanceof Error ? error.message : String(error),
        } satisfies HostToWorker);
      }
    };
    try {
      if (message.kind === "tool-call") {
        const target = session.ptcTools.find((candidate) => candidate.name === message.name);
        if (!target) throw new Error(`tool '${message.name}' is not bridged into the sandbox`);
        // The config is passed explicitly because this handler runs from the
        // worker's message event, outside the eval call's async context — the
        // graph context a filesystem write needs would otherwise be missing.
        const raw = await target.invoke(
          (typeof message.args === "object" && message.args !== null
            ? message.args
            : {}) as Record<string, unknown>,
          session.config,
        );
        const value = unwrapToolEnvelope(raw);
        if (message.name === "read_file") assertReadNotTruncated(value);
        reply({ kind: "settle", id: message.id, value });
        return;
      }
      const taskTool = session.taskTool;
      if (!taskTool) throw new Error("subagent dispatch is not available in this sandbox");
      if (gatedSubagents.has(message.subagentType)) {
        throw new Error(
          `subagent "${message.subagentType}" asks for approval before some tool calls, and an approval can't pause sandboxed code. Delegate it with the task tool directly.`,
        );
      }
      const responseSchema = message.responseSchema;
      if (responseSchema !== undefined) validateResponseSchema(responseSchema);
      const args = { description: message.description, subagent_type: message.subagentType };
      // `toolCall` is the eval call. The tool wrapper falls back to its id when the
      // args aren't a ToolCall, so without a per-dispatch call every task() from one
      // eval reports the eval call's id and the SDK folds them into one delegation.
      const evalCallId = (session.config as ToolRunnableConfig).toolCall?.id;
      const config: ToolRunnableConfig = {
        ...session.config,
        ...(evalCallId && {
          toolCall: {
            type: "tool_call",
            id: `${evalCallId}:task:${message.id}`,
            name: taskTool.name,
            args,
          },
        }),
        // A pause can't suspend guest code, so the subagent gets no `ask_user`.
        configurable: {
          ...session.config.configurable,
          [NO_ASK_USER_CONFIG_KEY]: true,
          ...(responseSchema !== undefined && {
            [SUBAGENT_RESPONSE_FORMAT_CONFIG_KEY]: asResponseFormat(responseSchema),
          }),
        },
      };
      const content = unwrapToolEnvelope(await taskTool.invoke(args, config));
      const value =
        responseSchema !== undefined && typeof content === "string"
          ? tryParseJson(content)
          : content;
      reply({ kind: "settle", id: message.id, value });
    } catch (error) {
      reply({
        kind: "settle",
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function startSession(key: string, config: RunnableConfig): SandboxSession {
    const workerData: EvalWorkerData = {
      toolNames: ptcTools.map((candidate) => candidate.name),
      maxPtcCalls: DEFAULT_MAX_PTC_CALLS,
      maxResultChars: options.maxResultChars,
      memoryLimitBytes: DEFAULT_MEMORY_LIMIT,
      maxStackSizeBytes: DEFAULT_MAX_STACK_SIZE,
      sessionId: key,
      subagentConcurrency: options.subagents && taskTool ? options.maxSubagentConcurrency : 0,
    };
    const worker = new Worker(WORKER_ENTRY, {
      workerData,
      execArgv: [...WORKER_EXEC_ARGV, ...workerExecArgv],
    });
    // A wedged sandbox must never be the reason the process cannot exit.
    worker.unref();
    const session: SandboxSession = {
      worker,
      ptcTools,
      taskTool,
      config,
      pendingEvals: new Map(),
      hostCallsInFlight: 0,
      ready: false,
    };
    // A terminated worker exits after its key may already hold a replacement.
    const retire = (reason: Error) => {
      if (sessions.get(key) === session) disposeSession(key, reason);
    };
    session.startupTimer = setTimeout(
      () =>
        retire(
          new Error(`the sandbox worker did not start within ${workerStartupTimeoutMs / 1000}s`),
        ),
      workerStartupTimeoutMs,
    );
    session.startupTimer.unref();
    worker.on("message", (message: WorkerToHost) => {
      if (message.kind === "ready") {
        clearTimeout(session.startupTimer);
        session.ready = true;
        if (session.hostCallsInFlight === 0) session.watchdog?.resume();
        return;
      }
      if (message.kind === "eval-result" || message.kind === "eval-error") {
        const waiter = session.pendingEvals.get(message.id);
        session.pendingEvals.delete(message.id);
        if (message.kind === "eval-result") {
          waiter?.resolve(message.text);
        } else {
          waiter?.reject(new Error(message.error));
          // A host-side throw means the isolate itself is suspect.
          retire(new Error("the sandbox failed and was restarted"));
        }
        return;
      }
      void settleHostCall(session, message);
    });
    worker.on("error", (error: unknown) =>
      retire(error instanceof Error ? error : new Error(String(error))),
    );
    worker.on("exit", (code) => retire(new Error(`the sandbox worker exited with code ${code}`)));
    sessions.set(key, session);
    return session;
  }

  function runEval(key: string, code: string, config: RunnableConfig): Promise<string> {
    if (config.signal?.aborted) {
      return Promise.reject(new Error("the sandbox run was cancelled"));
    }
    const session = sessions.get(key) ?? startSession(key, config);
    session.config = config;
    clearTimeout(session.idleTimer);

    const id = ++nextEvalId;
    return new Promise<string>((resolve, reject) => {
      const settle = () => {
        watchdog.pause();
        if (session.watchdog === watchdog) session.watchdog = undefined;
        config.signal?.removeEventListener("abort", onAbort);
        session.pendingEvals.delete(id);
        if (session.pendingEvals.size === 0 && sessions.get(key) === session) {
          session.idleTimer = setTimeout(() => disposeSession(key), SESSION_IDLE_MS);
          session.idleTimer.unref();
        }
      };
      const onAbort = () => {
        settle();
        // Terminating is the only way to stop guest code that never awaits, and
        // discarding the whole isolate avoids upstream's dispose-during-GC crash.
        disposeSession(key, new Error("the run was cancelled"));
        reject(new Error("the sandbox run was cancelled"));
      };
      const watchdog = new Watchdog(options.executionTimeoutMs + workerGraceMs, () => {
        settle();
        disposeSession(key);
        reject(new Error("the sandbox worker stopped responding and was restarted"));
      });
      // Evals in a session are serialized, so a host call already in flight was
      // detached by an earlier eval that ended (timed out or failed) before it
      // settled. Until it does this eval runs unwatched: calls carry no eval id.
      session.watchdog = watchdog;
      if (session.ready && session.hostCallsInFlight === 0) watchdog.resume();
      session.pendingEvals.set(id, {
        resolve: (text) => {
          settle();
          resolve(text);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });
      config.signal?.addEventListener("abort", onAbort, { once: true });
      session.worker.postMessage({
        kind: "eval",
        id,
        code,
        timeoutMs: options.executionTimeoutMs,
      } satisfies HostToWorker);
    });
  }

  const evalTool = tool(
    async (input: { code: string }, config: RunnableConfig): Promise<string> => {
      const key = sessionKey(config.configurable);
      const run = (evalQueues.get(key) ?? Promise.resolve()).then(() =>
        runEval(key, input.code, config),
      );
      const tail = run.catch(() => {});
      evalQueues.set(key, tail);
      void tail.then(() => {
        if (evalQueues.get(key) === tail) evalQueues.delete(key);
      });
      return await run;
    },
    {
      name: template.name,
      description: template.description,
      schema: template.schema,
      ...(template.metadata !== undefined && { metadata: template.metadata }),
    },
  );

  return {
    ...upstream,
    tools: [evalTool],
    wrapModelCall: async (
      request: { tools?: ToolLike[] },
      handler: (request: unknown) => unknown,
    ) => {
      const agentTools = request.tools ?? [];
      const byName = new Map(
        agentTools.filter((candidate) => candidate.name !== template.name)
          .map((candidate) => [candidate.name, candidate]),
      );
      // Concurrent invocations share this binding, and one's final call carries no tools.
      if (agentTools.length > 0) {
        ptcTools = options.ptc
          .map((name) => byName.get(name))
          .filter((candidate): candidate is ToolLike => candidate !== undefined);
      }
      taskTool = agentTools.find((candidate) => candidate.name === "task") ?? taskTool;
      // Upstream still builds the system prompt, including the generated `tools.*`
      // type declarations, off the same tool list.
      return await (upstream.wrapModelCall as (r: unknown, h: unknown) => Promise<unknown>)(
        request,
        handler,
      );
    },
    afterAgent: async (state: unknown, runtime: { configurable?: SessionConfigurable }) => {
      disposeSession(sessionKey(runtime.configurable));
      return await (
        upstream.afterAgent as
          | ((s: unknown, r: unknown) => Promise<unknown>)
          | undefined
      )?.(state, runtime);
    },
  };
}

const READ_HEADER_RE = /^@@ lines (\d+)-(\d+)(?: of (\d+))?((?: \| [^|]*)*) @@$/;

/**
 * Upstream's guest bridge strips `read_file`'s status header, the only place a
 * page cut at the size cap says so, so a cut page must fail rather than pass
 * for a complete one.
 */
function assertReadNotTruncated(value: unknown): void {
  const text =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value
            .map((block: { type?: unknown; text?: unknown }) =>
              block?.type === "text" && typeof block.text === "string" ? block.text : "",
            )
            .join("\n")
        : "";
  // The header sits within the first few lines, under any bracketed notices;
  // bounding the scan avoids splitting a full page on every bridged read.
  for (const line of text.split("\n", 8)) {
    const match = READ_HEADER_RE.exec(line);
    if (!match) {
      if (/^\[.*\]$/.test(line)) continue;
      return;
    }
    const [, start, end, total, fields = ""] = match;
    const of = total === undefined ? "" : ` of ${total}`;
    if (fields.includes("| truncated mid-line")) {
      throw new Error(
        `line ${start}${of} alone exceeds the read size cap, so it cannot be read whole; ` +
          `continue from offset ${start} to skip it`,
      );
    }
    if (fields.includes("| truncated due to size")) {
      const fitted = Number(end) - Number(start) + 1;
      throw new Error(
        `the page exceeded the read size cap and only lines ${start}-${end}${of} fit; ` +
          `re-read with offset ${Number(start) - 1} and limit ${fitted}, ` +
          `then continue from offset ${end}`,
      );
    }
    return;
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
