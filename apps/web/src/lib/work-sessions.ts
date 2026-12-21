/** Splits a Todo work thread into its check-in sessions; each check-in run starts with its prompt as a user message. */
import { checkInMarker, type TodoEvent } from "@pizza-bot/core";
import type { UIMessageLike, UIPartLike } from "@/projection";

type ToolPartLike = Extract<UIPartLike, { toolCallId: string }>;

export interface WorkStep {
  id: string;
  name: string;
  state: ToolPartLike["state"];
}

export interface WorkSession {
  /** The check-in prompt that started it. */
  prompt?: string;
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
      const prompt = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
      current = { prompt, steps: [] };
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

/** The session a check-in event started, found by the marker its prompt ends with. */
export function sessionForCheckIn(sessions: readonly WorkSession[], eventId: string): WorkSession | undefined {
  const marker = checkInMarker(eventId);
  return sessions.find((session) => session.prompt?.trimEnd().endsWith(marker));
}

/** How the check-in ended, when the Todo recorded it before the thread's next check-in. */
export function checkInOutcome(history: readonly TodoEvent[], eventId: string): "failed" | "interrupted" | undefined {
  const start = history.findIndex((e) => e.id === eventId);
  const threadId = history[start]?.threadId;
  if (start < 0 || !threadId) return undefined;
  for (const event of history.slice(start + 1)) {
    if (event.threadId !== threadId) continue;
    if (event.kind === "check-in") return undefined;
    if (event.kind === "failed" || event.kind === "interrupted") return event.kind;
  }
  return undefined;
}
