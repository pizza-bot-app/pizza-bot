/** Drives the real graph, since subagents get only the middleware this package mounts on them. */
import { describe, expect, it } from "vitest";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { MemorySaver } from "@langchain/langgraph";
import type { AgentCatalog } from "@pizza-bot/core";
import { createPizzaBotAgent } from "./index.js";

const ROOT_PROMPT = "Help the user.";
const WORKER_PROMPT = "Complete the worker task.";
const SUMMARY = "Summary of the earlier work.";
const REPLY_CHARS = 6_000;
const WORKER_TOOL_TURNS = 12;

const agents: AgentCatalog = new Map([[
  "worker",
  {
    id: "worker",
    name: "Worker",
    description: "Handles delegated work.",
    systemPrompt: WORKER_PROMPT,
    source: "user",
    declaredTools: [],
    skills: [],
    interruptOn: {},
  },
]]);

/** Delegates once; the worker then writes long replies between tool calls. */
class LongWorkerModel extends BaseChatModel<Record<string, never>> {
  readonly workerInputs: string[] = [];
  summaries = 0;
  private rootCalls = 0;

  override get profile() {
    return { maxInputTokens: 8_000 };
  }

  _llmType(): string {
    return "long-worker";
  }

  override bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]) {
    const message = this.reply(messages);
    return { generations: [{ message, text: message.text }] };
  }

  private reply(messages: BaseMessage[]): AIMessage {
    const system = messages.filter((m) => m.getType() === "system").map((m) => m.text).join("\n");
    if (system.includes(WORKER_PROMPT)) {
      const turn = this.workerInputs.push(messages.map((m) => m.text).join("\n"));
      if (turn > WORKER_TOOL_TURNS) return new AIMessage("Worker finished.");
      return new AIMessage({
        content: "x".repeat(REPLY_CHARS),
        tool_calls: [{ id: `ls-${turn}`, name: "ls", args: { path: "/" }, type: "tool_call" }],
      });
    }
    if (system.includes(ROOT_PROMPT)) {
      return this.rootCalls++ === 0
        ? new AIMessage({
            content: "",
            tool_calls: [{
              id: "task-1",
              name: "task",
              args: { description: "Do the work.", subagent_type: "worker" },
              type: "tool_call",
            }],
          })
        : new AIMessage("Done.");
    }
    this.summaries++;
    return new AIMessage(SUMMARY);
  }
}

describe("subagent summarization", () => {
  it("compacts a long subagent history instead of outgrowing the model's context", async () => {
    const model = new LongWorkerModel({});
    const agent = await createPizzaBotAgent(ROOT_PROMPT, {
      model,
      agents,
      checkpointer: new MemorySaver(),
    });
    const threadId = `summarization_${Math.random().toString(36).slice(2)}`;
    for await (const _ of agent.streamRun(
      { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Delegate." }] }] },
      { threadId },
    )) {
      // Drain so the subagent finishes.
    }

    expect(model.workerInputs).toHaveLength(WORKER_TOOL_TURNS + 1);
    expect(model.summaries).toBeGreaterThan(0);
    expect(model.workerInputs.at(-1)).toContain(SUMMARY);
    expect(Math.max(...model.workerInputs.map((input) => input.length))).toBeLessThan(REPLY_CHARS * 5);
    const { values } = await agent.getState(threadId);
    expect(JSON.stringify(values.messages)).not.toContain(SUMMARY);
  });
});
