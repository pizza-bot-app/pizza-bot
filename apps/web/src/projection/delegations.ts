/**
 * Delegations (`task` tool calls) from `tasks` stream chunks and checkpointed messages.
 * A `task` call runs as a `tools` Send whose input carries the call as `lg_tool_call`;
 * the subagent then streams under `[...namespace, "tools:<task id>"]`.
 */
import type { RawMessage } from "./messages.js";
import type { DelegationInfo } from "./thread-slice.js";

export interface TaskDelegation {
  delegationId: string;
  taskId: string;
  /** The subagent's own namespace, the one its chunks and checkpoints use. */
  namespace: string[];
  subagent?: string;
  title?: string;
  parentId: string | null;
  depth: number;
  startedAt: number;
  completedAt?: number;
  error?: string;
  paused: boolean;
}

export type TaskDelegations = ReadonlyMap<string, TaskDelegation>;

interface TaskChunk {
  id?: unknown;
  name?: unknown;
  input?: { lg_tool_call?: { id?: unknown; name?: unknown; args?: unknown } };
  error?: unknown;
  interrupts?: unknown;
}

/** `delegations` with one `tasks` chunk folded in; the same map when the chunk is not a delegation's. */
export function foldDelegationChunk(
  delegations: TaskDelegations,
  namespace: readonly string[],
  chunk: unknown,
  now: number,
): TaskDelegations {
  const data = chunk as TaskChunk | undefined;
  if (!data || typeof data.id !== "string" || data.name !== "tools") return delegations;
  const taskId = data.id;
  if ("input" in data) {
    const call = data.input?.lg_tool_call;
    if (call?.name !== "task" || typeof call.id !== "string") return delegations;
    const args = (call.args ?? {}) as { subagent_type?: unknown; description?: unknown };
    const parent = [...delegations.values()].find((d) => sameNamespace(d.namespace, namespace));
    const prior = delegations.get(call.id);
    const next = new Map(delegations);
    next.set(call.id, {
      delegationId: call.id,
      taskId,
      namespace: [...namespace, `tools:${taskId}`],
      ...(typeof args.subagent_type === "string" ? { subagent: args.subagent_type } : {}),
      ...(typeof args.description === "string" ? { title: args.description } : {}),
      parentId: parent?.delegationId ?? null,
      depth: (parent?.depth ?? 0) + 1,
      // A resumed task starts again under the same id; it began when it first started.
      startedAt: prior?.startedAt ?? now,
      paused: false,
    });
    return next;
  }
  const owner = [...delegations.values()].find(
    (d) => d.taskId === taskId && sameNamespace(d.namespace.slice(0, -1), namespace),
  );
  if (!owner) return delegations;
  const interrupts = Array.isArray(data.interrupts) ? data.interrupts : [];
  const error = errorText(data.error);
  // A subagent's pause reaches its `task` call as a GraphInterrupt, whose message is the interrupts.
  const paused = interrupts.length > 0 || (error !== undefined && isSerializedInterrupts(error));
  const next = new Map(delegations);
  next.set(owner.delegationId, {
    ...owner,
    paused,
    ...(paused ? {} : { completedAt: owner.completedAt ?? now }),
    ...(!paused && error !== undefined ? { error } : {}),
  });
  return next;
}

/** A delegation's state as the SDK tracks it from the root messages (`StreamOrchestrator.subagents`). */
export interface SubagentLike {
  id: string;
  toolCall: { args: { subagent_type?: unknown; description?: unknown } };
  status: "pending" | "running" | "complete" | "error";
  result: string | null;
  error?: string | null;
  namespace: string[];
  parentId: string | null;
  depth: number;
}

export interface DelegationInputs {
  subagents: Iterable<SubagentLike>;
  tasks: TaskDelegations;
  messages: RawMessage[];
  /** A pending interrupt halts the whole graph, so unfinished delegations wait on the user. */
  interrupted: boolean;
}

export function projectDelegations(inputs: DelegationInputs): Record<string, DelegationInfo> {
  const batches = taskCallBatches(inputs.messages);
  const toolErrors = taskCallErrors(inputs.messages);
  const sdk = new Map([...inputs.subagents].map((s) => [s.id, s]));
  const ids = new Set([...sdk.keys(), ...inputs.tasks.keys()]);
  const out: Record<string, DelegationInfo> = {};
  for (const id of ids) {
    const s = sdk.get(id);
    const t = inputs.tasks.get(id);
    const subagent = stringOr(s?.toolCall.args.subagent_type) ?? t?.subagent;
    if (!subagent) continue;
    const title = stringOr(s?.toolCall.args.description) ?? t?.title;
    const errorText = toolErrors.get(id) ?? (s?.status === "error" ? s.error ?? undefined : undefined) ?? t?.error;
    const done = s?.status === "complete" || (t?.completedAt !== undefined && !t.paused);
    const status: DelegationInfo["status"] =
      errorText !== undefined || s?.status === "error"
        ? "error"
        : done
          ? "completed"
          : inputs.interrupted || t?.paused
            ? "awaiting-input"
            : "running";
    const batchId = batches.get(id);
    out[id] = {
      delegationId: id,
      subagent,
      ...(title ? { title } : {}),
      status,
      ...(s?.result != null ? { output: s.result } : {}),
      ...(errorText !== undefined ? { errorText } : {}),
      // Only a streamed `tasks` chunk times a delegation; one read back from a checkpoint has no timing.
      ...(t ? { startedAt: t.startedAt } : {}),
      ...(t?.completedAt !== undefined ? { completedAt: t.completedAt } : {}),
      parentId: t?.parentId ?? s?.parentId ?? null,
      depth: t?.depth ?? s?.depth ?? 1,
      ...(batchId ? { batchId } : {}),
    };
  }
  return out;
}

/** The AI message that dispatched each `task` call; calls from one message ran as one batch. */
function taskCallBatches(messages: RawMessage[]): Map<string, string> {
  const byCallId = new Map<string, string>();
  for (const m of messages) {
    const kw = m.kwargs ?? m;
    const calls = m.tool_calls ?? kw.tool_calls ?? [];
    const rawId = m.id ?? kw.id;
    const msgId = Array.isArray(rawId) ? rawId.join("/") : typeof rawId === "string" ? rawId : undefined;
    if (!msgId || calls.length === 0) continue;
    for (const c of calls) {
      if (c.name === "task" && typeof c.id === "string") byCallId.set(c.id, msgId);
    }
  }
  return byCallId;
}

function taskCallErrors(messages: RawMessage[]): Map<string, string> {
  const errors = new Map<string, string>();
  for (const m of messages) {
    const kw = m.kwargs ?? m;
    const callId = m.tool_call_id ?? kw.tool_call_id;
    const status = m.status ?? kw.status;
    if (typeof callId !== "string" || status !== "error") continue;
    const content = m.content ?? kw.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text ?? "") : ""))
              .filter(Boolean)
              .join("\n")
          : "";
    errors.set(callId, text || "Delegated task failed.");
  }
  return errors;
}

function sameNamespace(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}

function stringOr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function errorText(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string") return raw;
  const message = (raw as { message?: unknown }).message;
  return typeof message === "string" ? message : JSON.stringify(raw);
}

/** `GraphInterrupt`'s message is `JSON.stringify` of its `Interrupt[]`. */
function isSerializedInterrupts(message: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return false;
  }
  return (
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every((entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) && "value" in entry)
  );
}
