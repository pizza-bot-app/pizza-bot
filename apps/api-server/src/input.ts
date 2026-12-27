import type { RunInput, MessagePart } from "@pizza-bot/core";
import type { NormalizedMessage } from "@pizza-bot/core";
import { parseAttachmentUrl } from "@pizza-bot/core";

export function toRunInput(body: unknown): RunInput {
  const obj = (body ?? {}) as Record<string, unknown>;
  const input = (obj.input ?? obj) as Record<string, unknown>;

  // ApiClient nests resume commands under input; other clients may not.
  const command = obj.command ?? input.command;
  if (command && typeof command === "object") {
    return { command: command as RunInput extends { command: infer C } ? C : never };
  }

  const rawMessages = input.messages;
  if (Array.isArray(rawMessages)) {
    return { messages: rawMessages.map(normalizeMessage) };
  }

  return { messages: [] };
}

const LANGCHAIN_ROLES = new Map<string, NormalizedMessage["role"]>([
  ["human", "user"],
  ["ai", "assistant"],
  ["system", "system"],
  ["tool", "tool"],
]);

function normalizeMessage(raw: unknown, i: number): NormalizedMessage {
  const m = (raw ?? {}) as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : `m_${i}`;
  const role = LANGCHAIN_ROLES.get(String(m.role ?? m.type)) ?? (m.role as NormalizedMessage["role"]) ?? "user";
  // LangChain message dicts carry string or block content; only text and stored
  // attachments pass, so a client cannot smuggle in synthetic tool events.
  if (Array.isArray(m.content)) {
    return { id, role, parts: m.content.map(normalizePart).filter((p): p is MessagePart => p !== null) };
  }
  const content = typeof m.content === "string" ? m.content : "";
  return { id, role, parts: [{ type: "text", text: content }] };
}

function normalizePart(raw: unknown): MessagePart | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (p.type === "text" && typeof p.text === "string") return { type: "text", text: p.text };
  if (p.type === "file" && typeof p.url === "string" && typeof p.mediaType === "string") {
    const attachmentId = parseAttachmentUrl(p.url);
    if (!attachmentId) return null;
    return {
      type: "file",
      url: p.url,
      mediaType: p.mediaType,
      ...(typeof p.name === "string" ? { name: p.name } : {}),
      attachmentId,
      ...(typeof p.sizeBytes === "number" ? { sizeBytes: p.sizeBytes } : {}),
    };
  }
  return null;
}
