/** Drives the real graph, since an orchestrator-only check misses subagents' model calls. */
import { describe, expect, it } from "vitest";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { SkillCatalog } from "@pizza-bot/core";
import { createPizzaBotAgent } from "./index.js";

interface CapturedCall {
  system: string;
  cacheControl: unknown;
}

function delegatingModel(name: string) {
  return class extends BaseChatModel<Record<string, never>> {
    static override lc_name(): string {
      return name;
    }

    readonly calls: CapturedCall[] = [];
    // Upstream's Bedrock middleware caches only Claude and Nova model IDs.
    readonly model = "global.anthropic.claude-opus-5-5";

    _llmType(): string {
      return "delegating";
    }

    // createAgent passes modelSettings through bindTools' call options.
    override bindTools(_tools: unknown[], kwargs?: Partial<this["ParsedCallOptions"]>) {
      return this.withConfig(kwargs ?? {});
    }

    async _generate(messages: BaseMessage[], options: this["ParsedCallOptions"]) {
      const system = messages.find((message) => message.getType() === "system");
      this.calls.push({
        system: typeof system?.content === "string" ? system.content : JSON.stringify(system?.content),
        cacheControl: (options as { cache_control?: unknown }).cache_control,
      });
      const message = this.calls.length === 1
        ? new AIMessage({
            content: "",
            tool_calls: [{
              id: "task-1",
              name: "task",
              args: { description: "Do the work.", subagent_type: "worker" },
              type: "tool_call",
            }],
          })
        : new AIMessage({ content: "done" });
      return { generations: [{ message, text: "" }] };
    }
  };
}

const workerSkill: SkillCatalog = new Map([[
  "worker",
  {
    id: "worker",
    name: "Worker",
    description: "Handles delegated work.",
    source: "user",
    declaredTools: [],
    interruptOn: {},
    files: [{
      path: "/skills/worker/SKILL.md",
      content: "---\nname: worker\ndescription: Handles delegated work.\n---\n\nComplete the worker task.",
    }],
  },
]]);

describe("prompt caching", () => {
  it.each(["ChatBedrockConverse", "ChatAnthropic"])(
    "requests a cache point on orchestrator and subagent calls for %s",
    async (name) => {
      const model = new (delegatingModel(name))({});
      const agent = await createPizzaBotAgent("Help the user.", { model, skills: workerSkill });
      for await (const _ of agent.streamProtocol(
        { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Delegate." }] }] },
        { threadId: `caching_${Math.random().toString(36).slice(2)}` },
      )) {
        // Drain so the subagent call runs.
      }

      const subagentCalls = model.calls.filter((call) => call.system.includes("Complete the worker task."));
      expect(subagentCalls.length).toBeGreaterThan(0);
      for (const call of model.calls) {
        expect(call.cacheControl).toMatchObject({ type: "ephemeral" });
      }
    },
  );

  it("leaves other providers' calls without cache_control", async () => {
    const model = new (delegatingModel("ChatOpenAI"))({});
    const agent = await createPizzaBotAgent("Help the user.", { model, skills: workerSkill });
    for await (const _ of agent.streamProtocol(
      { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Delegate." }] }] },
      { threadId: `caching_${Math.random().toString(36).slice(2)}` },
    )) {
      // Drain so the subagent call runs.
    }

    expect(model.calls.length).toBeGreaterThan(1);
    for (const call of model.calls) expect(call.cacheControl).toBeUndefined();
  });
});
