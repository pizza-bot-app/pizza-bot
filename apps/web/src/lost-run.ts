/** Recovery for a run the server no longer holds: it restarted, or dropped the ended run's buffer. */
import type { UIMessageLike } from "@/projection";

/** The orchestrator's pending error for a lost run; `cutOff` is unset until the thread is read again. */
export interface LostRun {
  error: unknown;
  cutOff?: boolean;
  /** The read has started; the run's end can be reported again before it settles. */
  reading?: true;
  /** The thread as that read left it; a later read decides anew whether the run was cut off. */
  read?: unknown;
}

export const CUT_OFF_RUN_MESSAGE = "This run was cut off before it finished. The server may have restarted.";

export const UNSAVED_MESSAGE =
  "This message wasn't saved before its run was lost. The server may have restarted. Retry to send it again.";

/** Only a run the server created can be lost; a 404 without one is a failed submit. */
export function isLostRun(error: unknown, run: { run_id?: string } | undefined): boolean {
  return run?.run_id !== undefined && (error as { status?: unknown } | null)?.status === 404;
}

/** The thread is being read again; what it holds, such as a pending approval, isn't known yet. */
export function isReadingLostRun(lost: LostRun | undefined): boolean {
  return lost !== undefined && lost.cutOff === undefined;
}

/** Reads the thread again and reports whether its checkpoint still has work left. */
export async function readCutOff(
  orchestrator: {
    hydrate(threadId: string): Promise<unknown>;
    readonly hydrationPromise: Promise<unknown>;
    readonly historyData: { data?: unknown; error?: unknown };
    readonly interrupts: ReadonlyArray<{ id?: string }>;
  },
  threadId: string,
): Promise<boolean> {
  let load = orchestrator.hydrate(threadId);
  await load;
  // The thread watcher can start another load over this one, and interrupts stay hidden until it settles.
  while (load !== orchestrator.hydrationPromise) {
    load = orchestrator.hydrationPromise;
    await load;
  }
  const { error } = orchestrator.historyData;
  if (error !== undefined && error !== null) return true;
  return hasWorkLeft(orchestrator);
}

interface HydratedThread {
  readonly historyData: { data?: unknown };
  readonly interrupts: ReadonlyArray<{ id?: string }>;
}

function threadHead(thread: HydratedThread): { next?: unknown[]; cutOff?: boolean } | undefined {
  return (thread.historyData.data as Array<{ next?: unknown[]; cutOff?: boolean }> | null | undefined)?.[0];
}

/** Whether the server reports the thread's last run was lost with an earlier server process. */
export function wasCutOff(thread: HydratedThread): boolean {
  return threadHead(thread)?.cutOff === true;
}

export function hasWorkLeft(thread: HydratedThread): boolean {
  // The SDK stands in an interrupt without an id for a graph that merely stopped partway.
  const answerable = thread.interrupts.some((interrupt) => interrupt.id !== undefined);
  return (threadHead(thread)?.next?.length ?? 0) > 0 && !answerable;
}

/** The saved user messages, which a turn sent next is told apart from. */
export function userMessageIds(messages: readonly UIMessageLike[]): Set<string> {
  return new Set(messages.flatMap((m) => (m.role === "user" && m.sourceMessageId ? [m.sourceMessageId] : [])));
}

interface TurnContent {
  text: string;
  attachments?: ReadonlyArray<{ url: string }>;
}

/** Whether the thread holds a sent turn. The server gives messages their ids, so only one not `seen` before counts. */
export function isTurnSaved(turn: TurnContent, seen: ReadonlySet<string>, messages: readonly UIMessageLike[]): boolean {
  return messages.some((message) => isSameTurn(turn, message) && !(message.sourceMessageId && seen.has(message.sourceMessageId)));
}

export function isSameTurn(turn: TurnContent, message: UIMessageLike | undefined): boolean {
  if (message?.role !== "user") return false;
  const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
  const files = message.parts.flatMap((part) => (part.type === "file" ? [part.url] : []));
  const sent = turn.attachments ?? [];
  return text === turn.text && files.length === sent.length && files.every((url, i) => url === sent[i]!.url);
}
