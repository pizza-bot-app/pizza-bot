/** Reads a standard runs-wire payload (`POST /threads/:id/runs[/stream]`) into a `RunInput`. */
import { HITL_DECISIONS, type NormalizedMessage, type RunInput } from "@pizza-bot/core";
import { toRunInput } from "./input.js";
import type { MultitaskStrategy } from "./run-manager.js";

export class RunRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 409 | 422 = 400,
  ) {
    super(message);
    this.name = "RunRequestError";
  }
}

type ResumeInput = Extract<RunInput, { command: unknown }>["command"];

export function resumeCommand(value: unknown, where: string): ResumeInput {
  if (isRecord(value) && typeof value.interruptId === "string" && value.interruptId.length > 0) {
    const valid =
      value.decisions === undefined
        ? "response" in value
        : !("response" in value) &&
          Array.isArray(value.decisions) &&
          value.decisions.length > 0 &&
          value.decisions.every(isDecision);
    if (valid) return value as unknown as ResumeInput;
  }
  throw new RunRequestError(
    "invalid_argument",
    `${where} must be { interruptId, response } to answer a question or { interruptId, decisions: [{ decision }] } to decide approvals, where decision is ${HITL_DECISIONS.join(", ")}`,
  );
}

function isDecision(value: unknown): boolean {
  return isRecord(value) && HITL_DECISIONS.some((decision) => decision === value.decision);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `messages-tuple` and `messages` both read the runtime's `messages` chunks as `[message, metadata]`. */
const STREAM_MODES = new Set(["values", "updates", "messages", "messages-tuple", "tools", "custom", "tasks", "checkpoints"]);
const STRATEGIES = new Set<MultitaskStrategy>(["reject", "interrupt", "rollback", "enqueue"]);

export interface StandardRunRequest {
  input: RunInput;
  configurable?: Record<string, unknown>;
  multitaskStrategy: MultitaskStrategy;
  cancelOnDisconnect: boolean;
  assistantId?: string;
  metadata?: Record<string, unknown>;
  /** What `GET /threads/:id/runs` reports and joins default to. */
  kwargs: { input?: unknown; command?: unknown; config?: unknown; stream_mode?: string[]; subgraphs: boolean };
}

export function parseRunRequest(body: unknown, threadId: string): StandardRunRequest {
  if (!isRecord(body)) throw new RunRequestError("invalid_argument", "request body must be a JSON object");
  const streamMode = [body.stream_mode ?? []].flat();
  if (!streamMode.every((mode): mode is string => typeof mode === "string")) {
    throw new RunRequestError("invalid_argument", "stream_mode must be a string or string[]");
  }
  // 422 is what the SDK retries without its optional run-event modes (`lifecycle`).
  const unsupported = streamMode.filter((mode) => !STREAM_MODES.has(mode));
  if (unsupported.length > 0) {
    throw new RunRequestError("unsupported_stream_mode", `unsupported stream_mode ${unsupported.join(", ")}`, 422);
  }
  const strategy = body.multitask_strategy ?? "enqueue";
  if (!STRATEGIES.has(strategy as MultitaskStrategy)) {
    throw new RunRequestError("invalid_argument", "multitask_strategy must be reject, interrupt, rollback or enqueue");
  }
  const config = isRecord(body.config) ? body.config : undefined;
  const configurable = runConfigurable(config, threadId);
  const input: RunInput =
    body.command != null
      ? { command: standardResume(body.command) }
      : chatInput(body.input);
  return {
    input,
    ...(configurable ? { configurable } : {}),
    multitaskStrategy: strategy as MultitaskStrategy,
    cancelOnDisconnect: body.on_disconnect === "cancel",
    ...(typeof body.assistant_id === "string" ? { assistantId: body.assistant_id } : {}),
    ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
    kwargs: {
      ...(body.input !== undefined ? { input: body.input } : {}),
      ...(body.command != null ? { command: body.command } : {}),
      ...(config ? { config } : {}),
      // An absent stream_mode streams every mode; the SDK reads `[]` as asking for no `values`.
      ...(streamMode.length > 0 ? { stream_mode: streamMode } : {}),
      subgraphs: body.stream_subgraphs === true,
    },
  };
}

/** Why a run cannot start on this thread, given the graph the thread runs (if any). */
export function graphRunRefusal(
  request: Pick<StandardRunRequest, "input" | "configurable">,
  threadGraphId: string | undefined,
): { error: string; message: string } | undefined {
  const requested = request.configurable?.graph_id;
  if (typeof requested === "string" && requested.length > 0 && requested !== threadGraphId) {
    return {
      error: "graph_mismatch",
      message: `This thread does not run graph ${requested}; start a graph run with POST /graphs/:id/runs or POST /plugins/:plugin/graphs/:id/runs.`,
    };
  }
  if (threadGraphId && "messages" in request.input) {
    return {
      error: "graph_thread",
      message: "This thread is a graph run and takes no chat messages; answer its pauses with command.resume.",
    };
  }
  return undefined;
}

function runConfigurable(config: Record<string, unknown> | undefined, threadId: string): Record<string, unknown> | undefined {
  const configurable = isRecord(config?.configurable) ? config.configurable : undefined;
  if (!configurable) return undefined;
  if (configurable.thread_id !== undefined && configurable.thread_id !== threadId) {
    throw new RunRequestError("thread_id_mismatch", `configurable.thread_id must match URL thread ${threadId}`);
  }
  // `__`-prefixed keys are SDK transport flags, not graph configuration.
  const kept = Object.entries(configurable).filter(([key]) => key !== "thread_id" && !key.startsWith("__"));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

function chatInput(input: unknown): RunInput {
  // An unread input would still run, and a finished thread would gain a blank reply.
  if (isRecord(input) && input.command != null) return { command: resumeCommand(input.command, "input.command") };
  const parsed = isRecord(input) && isMessageList(input.messages) ? toRunInput({ input }) : undefined;
  if (!parsed || !("messages" in parsed) || parsed.messages.some(isEmptyUserMessage)) {
    throw new RunRequestError(
      "invalid_argument",
      "input must be { messages: [{ role, content }] }, where content is a string or content blocks, and a user message has text or a stored attachment; an empty messages array re-runs an unanswered turn",
    );
  }
  return parsed;
}

/** Normalizing drops the parts a run can't use, which can leave a message empty. */
function isEmptyUserMessage({ role, parts }: NormalizedMessage): boolean {
  return role === "user" && !parts.some((part) => part.type === "file" || (part.type === "text" && part.text.trim().length > 0));
}

function isMessageList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((message) => isRecord(message) && (typeof message.content === "string" || Array.isArray(message.content)))
  );
}

/** `{ resume: { [interruptId]: answer } }`, as the SDK sends it, or our `{ resume: { interruptId, ... } }`. */
function standardResume(command: unknown): ResumeInput {
  if (!isRecord(command)) throw new RunRequestError("invalid_argument", "command must be an object");
  if (command.goto != null || command.update != null) {
    throw new RunRequestError("invalid_argument", "command takes only resume; goto and update are not supported");
  }
  const resume = command.resume;
  if (isRecord(resume) && "interruptId" in resume) return resumeCommand(resume, "command.resume");
  const entries = isRecord(resume) ? Object.entries(resume) : [];
  if (entries.length !== 1) {
    throw new RunRequestError("invalid_argument", "command.resume must map exactly one interrupt id to its answer");
  }
  const [[interruptId, answer]] = entries as [[string, unknown]];
  return resumeCommand(
    isRecord(answer) && Array.isArray(answer.decisions)
      ? { interruptId, decisions: answer.decisions }
      : { interruptId, response: answer },
    "command.resume",
  );
}
