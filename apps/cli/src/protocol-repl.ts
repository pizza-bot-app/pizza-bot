import { Client } from "@langchain/langgraph-sdk";
import { ASSISTANT_ID } from "@pizza-bot/core";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

export interface TurnConfig {
  model?: string;
}

interface MessageChunk {
  type?: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{ name?: string; args?: unknown }>;
  tool_call_chunks?: unknown[];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
    .join("");
}

/** Streams one turn over the standard runs wire; only the root graph's events reach the terminal. */
export async function renderProtocolTurn(
  client: Client,
  threadId: string,
  text: string,
  stdout: NodeJS.WriteStream,
  cfg: TurnConfig = {},
): Promise<void> {
  stdout.write("\x1b[33mbot › \x1b[0m");
  let wroteText = false;

  try {
    const stream = client.runs.stream(threadId, ASSISTANT_ID, {
      input: { messages: [{ role: "user", content: text }] },
      ...(cfg.model ? { config: { configurable: { model: cfg.model } } } : {}),
      streamMode: ["messages-tuple", "updates"],
      multitaskStrategy: "enqueue",
    });
    for await (const { event, data } of stream) {
      if (event === "messages") {
        const [chunk] = data as [MessageChunk, unknown];
        if (chunk.type === "AIMessageChunk" || chunk.type === "ai") {
          const delta = textOf(chunk.content);
          if (delta) {
            stdout.write(delta);
            wroteText = true;
          }
        } else if (chunk.type === "tool") {
          stdout.write(dim(`  [tool ← ${JSON.stringify(chunk.content)}]\n`));
        }
        continue;
      }
      if (event === "updates") {
        const update = data as Record<string, { messages?: MessageChunk[] } | unknown[] | undefined>;
        const interrupts = update.__interrupt__;
        if (Array.isArray(interrupts) && interrupts.length > 0) {
          // CLI mode reports HITL pauses but does not collect a decision.
          stdout.write(dim(`\n  [paused for human approval: ${JSON.stringify(interrupts.map((it) => (it as { value?: unknown }).value))}]\n`));
          stdout.write(dim("  (HITL decisions aren't supported in CLI mode)\n"));
          continue;
        }
        for (const node of Object.values(update)) {
          if (!node || Array.isArray(node) || typeof node !== "object") continue;
          for (const message of node.messages ?? []) {
            for (const call of message.tool_calls ?? []) {
              const label = call.name === "task" ? "delegate" : `tool → ${call.name}`;
              stdout.write(dim(`\n  [${label}(${JSON.stringify(call.args ?? {})})]\n`));
            }
          }
        }
        continue;
      }
      if (event === "error") {
        const d = data as { error?: string; message?: string };
        stdout.write(red(`\n  [run failed: ${d.message ?? d.error ?? "unknown"}]`));
      }
    }
  } catch (err) {
    stdout.write(red(`\n  [stream failed: ${err instanceof Error ? err.message : String(err)}]`));
  }

  if (!wroteText) stdout.write(dim("(no text)"));
  stdout.write("\n\n");
}

export function buildProtocolClient(baseUrl: string, apiToken?: string): Client {
  const token = apiToken?.trim();
  return new Client({
    apiUrl: baseUrl.replace(/\/$/, ""),
    ...(token ? { defaultHeaders: { authorization: `Bearer ${token}` } } : {}),
  });
}
