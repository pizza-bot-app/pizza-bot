/** Maps a run input (message turn, graph input, or resume) to LangGraph input. */
import { Command } from "@langchain/langgraph";
import type { InputResponseCommand, RunInput, ResumeCommand, MessagePart } from "@pizza-bot/core";

export function toLangGraphInput(
  input: RunInput,
  opts: { keyDecisions?: boolean } = {},
): { messages: unknown[] } | { input: Record<string, unknown> } | Command {
  if ("graphInput" in input) return { input: input.graphInput };
  if ("command" in input) {
    const command = input.command;
    // Keyed by interrupt id so one resume cannot also satisfy a different parallel pause.
    if (isInputResponse(command)) {
      return new Command({ resume: { [command.interruptId]: command.response } });
    }
    const decisions = toResumePayload(command);
    return new Command({ resume: opts.keyDecisions ? { [command.interruptId]: decisions } : decisions });
  }
  return {
    messages: input.messages.map((m) => ({ role: m.role, content: toContent(m.parts) })),
  };
}

/**
 * A failed or stopped turn leaves its user message checkpointed with no reply,
 * so sending that message again re-runs the turn instead of repeating it.
 */
export function withoutResentTurn(
  input: { messages: unknown[] } | Command,
  lastCheckpointed: unknown,
): { messages: unknown[] } | Command {
  if (!("messages" in input) || input.messages.length !== 1) return input;
  const [sent] = input.messages as Array<{ role?: unknown; content?: unknown }>;
  if (sent?.role !== "user" || !isHumanMessage(lastCheckpointed)) return input;
  return JSON.stringify(sent.content) === JSON.stringify(lastCheckpointed.content)
    ? { messages: [] }
    : input;
}

/**
 * Repeats the thread's unanswered messages ahead of a turn. A run killed as it
 * started leaves its message in input the graph never took in, which the next
 * input replaces. Those the graph did take in keep their ids, so they stay single.
 */
export function withUnansweredMessages(
  input: { messages: unknown[] } | Command,
  checkpointed: readonly unknown[],
): { messages: unknown[] } | Command {
  if (!("messages" in input)) return input;
  const answered = checkpointed.findLastIndex((message) => !isHumanMessage(message));
  return { messages: [...checkpointed.slice(answered + 1), ...input.messages] };
}

function isHumanMessage(message: unknown): message is { content: unknown } {
  if (!message || typeof message !== "object") return false;
  const getType = (message as { getType?: unknown }).getType;
  return typeof getType === "function" && getType.call(message) === "human";
}

/**
 * Keep attachment references in checkpointed messages. The model-call middleware
 * resolves them to base64 blocks without persisting the bytes.
 */
function toContent(parts: MessagePart[]): string | Array<Record<string, unknown>> {
  if (!parts.some((p) => p.type === "file")) {
    return parts.map((p) => (p.type === "text" || p.type === "reasoning" ? p.text : "")).join("");
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const p of parts) {
    if ((p.type === "text" || p.type === "reasoning") && p.text.length > 0) {
      blocks.push({ type: "text", text: p.text });
    } else if (p.type === "file") {
      blocks.push({
        type: "file",
        url: p.url,
        mimeType: p.mediaType,
        ...(p.name ? { name: p.name } : {}),
      });
    }
  }
  return blocks;
}

function isInputResponse(cmd: ResumeCommand | InputResponseCommand): cmd is InputResponseCommand {
  return "response" in cmd && !("decisions" in cmd);
}

function toResumePayload(cmd: ResumeCommand): { decisions: unknown[] } {
  return {
    decisions: cmd.decisions.map((d) => {
      switch (d.decision) {
        case "edit":
          // HITL requires the edited action to retain the interrupted tool name.
          return { type: "edit", editedAction: { name: d.editedName, args: d.editedArgs } };
        case "reject":
          return { type: "reject", message: d.message };
        case "respond":
          return { type: "respond", message: d.message };
        case "approve":
          return { type: "approve" };
        default:
          throw new Error(`Unknown approval decision ${JSON.stringify(d.decision)}.`);
      }
    }),
  };
}
