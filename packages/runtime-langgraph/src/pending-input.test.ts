/** Drives the real graph from a run killed after its input was checkpointed but before the graph took it in. */
import { describe, expect, it } from "vitest";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { MemorySaver } from "@langchain/langgraph";
import type { RunInput } from "@pizza-bot/core";
import { createPizzaBotAgent } from "./index.js";

class RecordingModel extends BaseChatModel<Record<string, never>> {
  readonly asked: string[][] = [];

  constructor() {
    super({});
  }

  _llmType(): string {
    return "recording";
  }

  override bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<{ generations: Array<{ message: AIMessage; text: string }> }> {
    this.asked.push(humanTexts(messages));
    return { generations: [{ message: new AIMessage("ok"), text: "ok" }] };
  }
}

/** Once armed, stops saving as soon as the input checkpoint's own writes are in. */
class KillableSaver extends MemorySaver {
  private state: "running" | "armed" | "input saved" | "killed" = "running";

  arm(): void {
    this.state = "armed";
  }

  restart(): void {
    this.state = "running";
  }

  override async put(...args: Parameters<MemorySaver["put"]>): ReturnType<MemorySaver["put"]> {
    if (this.state === "input saved" || this.state === "killed") {
      this.state = "killed";
      throw new Error("server killed");
    }
    const saved = await super.put(...args);
    if (this.state === "armed" && args[2].source === "input") this.state = "input saved";
    return saved;
  }

  override async putWrites(...args: Parameters<MemorySaver["putWrites"]>): Promise<void> {
    if (this.state !== "killed") await super.putWrites(...args);
  }
}

function humanTexts(messages: BaseMessage[]): string[] {
  // The model sees each message under a line saying when it was sent.
  return messages.filter((m) => m.getType() === "human").map((m) => m.text.split("\n").at(-1)!);
}

const say = (...texts: string[]): RunInput => ({
  messages: texts.map((text, i) => ({ id: `u${i}`, role: "user", parts: [{ type: "text", text }] })),
});
const RETRY = say();

async function harness(earlier: string[]) {
  const model = new RecordingModel();
  const checkpointer = new KillableSaver();
  const agent = await createPizzaBotAgent("Help the user.", { model, checkpointer });
  const run = async (input: RunInput) => {
    for await (const chunk of agent.streamRun(input, { threadId: "t" })) void chunk;
  };
  for (const text of earlier) await run(say(text));
  return {
    run,
    runKilled: async (input: RunInput) => {
      checkpointer.arm();
      await expect(run(input)).rejects.toThrow("server killed");
      checkpointer.restart();
    },
    asked: () => model.asked.at(-1),
    saved: async () => humanTexts((await agent.getState("t")).values.messages as unknown as BaseMessage[]),
  };
}

describe.each([
  ["a new thread", []],
  ["a thread with an earlier turn", ["before"]],
])("a message left pending by a killed run on %s", (_label, earlier) => {
  it.each([
    ["retrying", RETRY, ["A"]],
    ["sending it again", say("A"), ["A"]],
    ["sending another message", say("B"), ["A", "B"]],
  ])("survives %s", async (_action, input, expected) => {
    const { run, runKilled, asked, saved } = await harness(earlier);
    await runKilled(say("A"));
    await run(input);
    expect(asked()).toEqual([...earlier, ...expected]);
    expect(await saved()).toEqual([...earlier, ...expected]);
  });

  it("survives being killed again", async () => {
    const { run, runKilled, asked, saved } = await harness(earlier);
    await runKilled(say("A"));
    await runKilled(say("B"));
    await runKilled(RETRY);
    await run(RETRY);
    expect(asked()).toEqual([...earlier, "A", "B"]);
    expect(await saved()).toEqual([...earlier, "A", "B"]);
  });
});
