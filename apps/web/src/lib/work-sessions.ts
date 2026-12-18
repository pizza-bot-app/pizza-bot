/** Splits a Todo work thread into its check-in sessions; each check-in run starts with its prompt as a user message. */
import type { TodoEvent } from "@pizza-bot/core";
import type { UIMessageLike, UIPartLike } from "@/projection";

type ToolPartLike = Extract<UIPartLike, { toolCallId: string }>;

export interface WorkStep {
  id: string;
  name: string;
  state: ToolPartLike["state"];
}

export interface WorkSession {
  steps: WorkStep[];
  /** The session's last assistant text, if it wrote any. */
  summary?: string;
}

function isToolPart(part: UIPartLike): part is ToolPartLike {
  return "toolCallId" in part;
}

/** Graph threads have no prompts, so the whole thread is one session. */
export function workSessions(messages: readonly UIMessageLike[]): WorkSession[] {
  const sessions: WorkSession[] = [];
  let current: WorkSession | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      current = { steps: [] };
      sessions.push(current);
      continue;
    }
    if (message.role !== "assistant") continue;
    if (!current) {
      current = { steps: [] };
      sessions.push(current);
    }
    for (const part of message.parts) {
      if (isToolPart(part)) {
        current.steps.push({ id: part.toolCallId, name: part.type.slice("tool-".length), state: part.state });
      } else if (part.type === "text" && part.text.trim()) {
        current.summary = part.text.trim();
      }
    }
  }
  return sessions;
}

/** Which session of its work thread a check-in event started, counting that thread's check-ins oldest first. */
export function checkInOrdinal(history: readonly TodoEvent[], eventId: string): number | undefined {
  const event = history.find((e) => e.id === eventId);
  if (!event || event.kind !== "check-in" || !event.threadId) return undefined;
  // The server counts past the loaded window; the fallback covers an event it has not re-read yet.
  if (event.session !== undefined) return event.session;
  const sameThread = history.filter((e) => e.kind === "check-in" && e.threadId === event.threadId);
  return sameThread.findIndex((e) => e.id === eventId);
}

/** Whether the check-in ended in a recorded failure before its thread's next check-in. */
export function checkInFailed(history: readonly TodoEvent[], eventId: string): boolean {
  const start = history.findIndex((e) => e.id === eventId);
  const threadId = history[start]?.threadId;
  if (start < 0 || !threadId) return false;
  for (const event of history.slice(start + 1)) {
    if (event.threadId !== threadId) continue;
    if (event.kind === "check-in") return false;
    if (event.kind === "failed") return true;
  }
  return false;
}
