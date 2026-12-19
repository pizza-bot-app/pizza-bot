import { toRunInput } from "./input.js";
import { HITL_DECISIONS, type RunInput, type RunOptions, type ThreadState } from "@pizza-bot/core";
import type { ProtocolRunManager } from "./protocol-run-manager.js";
import { dispatchesAction, type ApprovalAuditor } from "./approval-audit.js";

export interface ProtocolCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface StateReader {
  getState(threadId: string): Promise<ThreadState>;
}

export type ProtocolCommandOutcome =
  | { kind: "success"; id: number; result: Record<string, unknown> }
  | { kind: "no_content" }
  | { kind: "cancellation_pending"; id: number }
  | { kind: "unknown_command"; method: string };

export class ProtocolCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolCommandError";
  }
}

export async function dispatchProtocolCommand(opts: {
  runs: ProtocolRunManager;
  stateReader: StateReader;
  threadId: string;
  command: ProtocolCommand;
  /** Absence leaves approvals unrecorded; it never blocks the decision. */
  approvalAuditor?: ApprovalAuditor | undefined;
}): Promise<ProtocolCommandOutcome> {
  const { runs, stateReader, threadId, command, approvalAuditor } = opts;
  assertThreadAuthority(command.params, threadId);

  switch (command.method) {
    case "run.start": {
      const handle = runs.start(
        threadId,
        runStartInput(command.params),
        runOptsFromCommand(command.params),
      );
      return { kind: "success", id: command.id, result: { run_id: handle.runId } };
    }
    case "input.respond": {
      const input = inputRespondInput(command.params);
      const resume = "command" in input ? input.command : undefined;
      const audit =
        approvalAuditor && dispatchesAction(resume)
          ? { record: approvalAuditor, resume }
          : undefined;
      // The resume consumes the interrupt, so the drafted args must be read first.
      const paused = audit ? await stateReader.getState(threadId) : undefined;
      const handle = runs.start(threadId, input, runOptsFromCommand(command.params));
      if (audit && paused) {
        void audit.record({
          threadId,
          runId: handle.runId,
          state: paused,
          resume: audit.resume,
        });
      }
      return { kind: "success", id: command.id, result: { run_id: handle.runId } };
    }
    case "run.stop": {
      const result = await runs.cancelAndWait(threadId);
      return result.accepted && !result.settled
        ? { kind: "cancellation_pending", id: command.id }
        : { kind: "no_content" };
    }
    case "state.get": {
      const state = await stateReader.getState(threadId);
      return {
        kind: "success",
        id: command.id,
        result: toProtocolState(state),
      };
    }
    default:
      return { kind: "unknown_command", method: String(command.method) };
  }
}

export function assertThreadAuthority(
  params: Record<string, unknown> | undefined,
  threadId: string,
): void {
  const cfg = (params?.config as { configurable?: { thread_id?: unknown } } | undefined)?.configurable;
  const configuredThreadId = cfg?.thread_id;
  if (configuredThreadId !== undefined && configuredThreadId !== threadId) {
    throw new ProtocolCommandError(
      "thread_id_mismatch",
      `configurable.thread_id must match URL thread ${threadId}`,
    );
  }
}

export function runOptsFromCommand(params: Record<string, unknown> | undefined): Partial<RunOptions> {
  const configurable = (params?.config as { configurable?: Record<string, unknown> } | undefined)?.configurable;
  if (!configurable) return {};
  const { thread_id: _threadId, ...rest } = configurable;
  return Object.keys(rest).length > 0 ? { configurable: rest } : {};
}

/** Why a command cannot run on this thread, given the graph the thread runs (if any). */
export function graphRefusal(
  command: ProtocolCommand,
  threadGraphId: string | undefined,
): { error: string; message: string } | undefined {
  if (command.method !== "run.start" && command.method !== "input.respond") return undefined;
  const requested = runOptsFromCommand(command.params).configurable?.graph_id;
  if (typeof requested === "string" && requested.length > 0 && requested !== threadGraphId) {
    return {
      error: "graph_mismatch",
      message: `This thread does not run graph ${requested}; start a run with POST /graphs/:id/runs.`,
    };
  }
  if (threadGraphId && command.method === "run.start" && "messages" in runStartInput(command.params)) {
    return {
      error: "graph_thread",
      message: "This thread is a graph run and takes no chat messages; answer its pauses with input.respond.",
    };
  }
  return undefined;
}

export function runStartInput(params: Record<string, unknown> | undefined): RunInput {
  const input = toRunInput({ input: params?.input, ...params });
  return "command" in input ? { command: resumeCommand(input.command, "run.start command") } : input;
}

export function inputRespondInput(params: Record<string, unknown> | undefined): RunInput {
  // SDK respond() places the resume command in response; a bare approval command is also accepted.
  const resume = params?.response === undefined ? params : params.response;
  return { command: resumeCommand(resume, "input.respond params.response") };
}

type ResumeInput = Extract<RunInput, { command: unknown }>["command"];

function resumeCommand(value: unknown, where: string): ResumeInput {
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
  throw new ProtocolCommandError(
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

function serializedMessageType(message: Record<string, unknown>): string | undefined {
  const getType = message.getType;
  if (typeof getType === "function") {
    try {
      const type = getType.call(message);
      if (typeof type === "string") return type;
    } catch {
      // Fall through to serialized constructor metadata.
    }
  }
  if (["human", "ai", "tool", "system", "function"].includes(String(message.type))) {
    return String(message.type);
  }
  const id = message.id;
  const constructorName = Array.isArray(id) ? id.at(-1) : undefined;
  return constructorName === "HumanMessage"
    ? "human"
    : constructorName === "AIMessage" || constructorName === "AIMessageChunk"
      ? "ai"
      : constructorName === "ToolMessage"
        ? "tool"
        : constructorName === "SystemMessage"
          ? "system"
          : constructorName === "FunctionMessage"
            ? "function"
            : undefined;
}

function toProtocolMessage(message: unknown): unknown {
  if (message == null || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  const kwargs =
    record.kwargs != null && typeof record.kwargs === "object"
      ? record.kwargs as Record<string, unknown>
      : undefined;
  const type = serializedMessageType(record);
  if (!type) return message;
  const fields = Object.fromEntries(
    Object.entries(kwargs ?? record).filter(([key, value]) =>
      !key.startsWith("lc_") && key !== "getType" && typeof value !== "function",
    ),
  );
  return {
    ...fields,
    type,
  };
}

function toProtocolValues(values: ThreadState["values"]): ThreadState["values"] {
  return Array.isArray(values.messages)
    ? {
        ...values,
        messages: values.messages.map(toProtocolMessage) as NonNullable<
          ThreadState["values"]["messages"]
        >,
      }
    : values;
}

function toProtocolTaskResult(result: unknown): unknown {
  if (result == null || typeof result !== "object" || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  return Array.isArray(record.messages)
    ? { ...record, messages: record.messages.map(toProtocolMessage) }
    : result;
}

export function toProtocolState(s: ThreadState): Record<string, unknown> {
  const interrupts = s.interrupts ?? [];
  const checkpoint = {
    thread_id: s.threadId,
    checkpoint_ns: s.checkpointNs ?? "",
    checkpoint_id: s.checkpointId || null,
    checkpoint_map: s.checkpointMap ?? null,
  };
  const tasks = s.tasks?.map((task) => ({
    id: task.id,
    name: task.name,
    ...(task.path ? { path: task.path } : {}),
    ...(task.result !== undefined ? { result: toProtocolTaskResult(task.result) } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
    interrupts: task.interrupts.map((interrupt) => ({
      id: interrupt.id,
      value: interrupt.value,
    })),
    checkpoint: task.checkpoint
      ? {
          thread_id: task.checkpoint.threadId,
          checkpoint_ns: task.checkpoint.checkpointNs,
          checkpoint_id: task.checkpoint.checkpointId ?? null,
          checkpoint_map: task.checkpoint.checkpointMap ?? null,
        }
      : null,
  }));
  return {
    values: toProtocolValues(s.values),
    next: s.next,
    checkpoint,
    metadata: s.metadata ?? {},
    parent_checkpoint: s.parentCheckpoint
      ? {
          thread_id: s.parentCheckpoint.threadId,
          checkpoint_ns: s.parentCheckpoint.checkpointNs,
          checkpoint_id: s.parentCheckpoint.checkpointId ?? null,
          checkpoint_map: s.parentCheckpoint.checkpointMap ?? null,
        }
      : null,
    checkpoint_id: s.checkpointId,
    thread_id: s.threadId,
    created_at: s.createdAt,
    ...(s.awaitingInput !== undefined ? { awaiting_input: s.awaitingInput } : {}),
    // An explicit empty list clears approvals resolved outside this client.
    tasks:
      tasks ??
      (interrupts.length > 0
        ? [{ interrupts: interrupts.map((i) => ({ id: i.id, value: i.value })) }]
        : []),
  };
}
