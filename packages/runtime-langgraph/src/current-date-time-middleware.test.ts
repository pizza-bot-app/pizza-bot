import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { MemorySaver } from "@langchain/langgraph";
import {
  SENT_AT_INSTRUCTIONS,
  SENT_AT_KEY,
  currentDateTimeMiddleware,
  sentAtLine,
} from "./current-date-time-middleware.js";
import { createPizzaBotAgent } from "./index.js";

const TZ = "America/Los_Angeles";

type Request = { messages: BaseMessage[]; systemMessage: SystemMessage };
type Hooks = {
  beforeModel: (state: { messages: BaseMessage[] }) => { messages: BaseMessage[] } | undefined;
  wrapModelCall: (request: Request, handler: (r: Request) => Promise<Request>) => Promise<Request>;
};

function hooks(now = () => new Date("2026-08-07T16:34:56.789Z")): Hooks {
  return currentDateTimeMiddleware({ now, timeZone: TZ }) as unknown as Hooks;
}

describe("sentAtLine", () => {
  it("formats local and absolute time at minute precision", () => {
    expect(sentAtLine(new Date("2026-08-07T16:34:56.789Z"), TZ)).toBe(
      "[Sent: Friday, August 7, 2026 at 9:34 AM PDT " +
        "(America/Los_Angeles; 2026-08-07T16:34:00.000Z)]",
    );
  });
});

describe("currentDateTimeMiddleware", () => {
  it("stamps only human messages that have no send time yet", () => {
    const stamped = new HumanMessage({
      id: "h1",
      content: "earlier",
      additional_kwargs: { [SENT_AT_KEY]: "2026-08-07T15:00:00.000Z" },
    });
    const update = hooks().beforeModel({
      messages: [
        stamped,
        new AIMessage({ id: "a1", content: "reply" }),
        new HumanMessage({ id: "h2", content: "newest", additional_kwargs: { keep: 1 } }),
      ],
    });
    expect(update?.messages).toHaveLength(1);
    expect(update?.messages[0]).toMatchObject({
      id: "h2",
      content: "newest",
      additional_kwargs: { keep: 1, [SENT_AT_KEY]: "2026-08-07T16:34:56.789Z" },
    });
    expect(hooks().beforeModel({ messages: [stamped] })).toBeUndefined();
  });

  it("renders stamps per message and keeps the system prompt fixed", async () => {
    const sentAt = "2026-08-07T16:34:56.789Z";
    const text = new HumanMessage({
      id: "h1",
      content: "hi",
      additional_kwargs: { [SENT_AT_KEY]: sentAt },
    });
    const blocks = new HumanMessage({
      id: "h2",
      content: [{ type: "text", text: "see file" }],
      additional_kwargs: { [SENT_AT_KEY]: sentAt },
    });
    const sent = await hooks().wrapModelCall(
      { messages: [text, blocks], systemMessage: new SystemMessage("Base prompt.") },
      async (request) => request,
    );
    const line = sentAtLine(new Date(sentAt), TZ);
    expect(sent.messages[0]?.content).toBe(`${line}\nhi`);
    expect(sent.messages[1]?.content).toEqual([
      { type: "text", text: line },
      { type: "text", text: "see file" },
    ]);
    expect(sent.messages[0]?.additional_kwargs).not.toHaveProperty(SENT_AT_KEY);
    expect(text.content).toBe("hi");
    expect(sent.systemMessage.text).toBe(`Base prompt.${SENT_AT_INSTRUCTIONS}`);
  });
});

class RecordingModel extends BaseChatModel<Record<string, never>> {
  readonly requests: BaseMessage[][] = [];

  _llmType(): string {
    return "recording";
  }

  override bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]) {
    this.requests.push(messages);
    const message = new AIMessage({ content: `reply ${this.requests.length}` });
    return { generations: [{ message, text: "" }] };
  }
}

describe("prompt cache prefix across turns", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-sends the earlier turn byte-for-byte when the clock has moved on", async () => {
    const model = new RecordingModel({});
    const agent = await createPizzaBotAgent("Help the user.", {
      model,
      checkpointer: new MemorySaver(),
    });
    const threadId = `clock_${Math.random().toString(36).slice(2)}`;
    const send = async (id: string, text: string) => {
      for await (const _ of agent.streamProtocol(
        { messages: [{ id, role: "user", parts: [{ type: "text", text }] }] },
        { threadId },
      )) {
        // Drain so the turn checkpoints.
      }
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-07T16:34:10.000Z"));
    await send("u1", "first");
    vi.setSystemTime(new Date("2026-08-07T16:41:30.000Z"));
    await send("u2", "second");

    const [first, second] = model.requests;
    const wire = (messages: BaseMessage[]) =>
      messages.map((m) => JSON.stringify([m.getType(), m.content]));
    expect(wire(second!).slice(0, first!.length)).toEqual(wire(first!));
    expect(String(first![1]?.content)).toMatch(/^\[Sent: .*16:34:00\.000Z\)\]\nfirst$/);
    expect(String(second!.at(-1)?.content)).toMatch(/^\[Sent: .*16:41:00\.000Z\)\]\nsecond$/);

    const state = await agent.getState(threadId);
    const stored = (state.values.messages ?? []).filter((m) => m.getType?.() === "human");
    expect(stored.map((m) => m.content)).toEqual(["first", "second"]);
    expect(stored.map((m) => m.additional_kwargs?.[SENT_AT_KEY])).toEqual([
      "2026-08-07T16:34:10.000Z",
      "2026-08-07T16:41:30.000Z",
    ]);
  });
});

class DelegatingModel extends BaseChatModel<Record<string, never>> {
  readonly requests: BaseMessage[][] = [];

  _llmType(): string {
    return "delegating";
  }

  override bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]) {
    this.requests.push(messages);
    const message = this.requests.length === 1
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
}

describe("subagent clock", () => {
  it("stamps the delegated task so a skill worker knows the time", async () => {
    const model = new DelegatingModel({});
    const agent = await createPizzaBotAgent("Help the user.", {
      model,
      skills: new Map([["worker", {
        id: "worker",
        name: "Worker",
        description: "Handles delegated work.",
        source: "user",
        declaredTools: [],
        interruptOn: {},
        files: [{
          path: "/skills/worker/SKILL.md",
          content: "---\nname: worker\ndescription: Handles delegated work.\n---\n\nWork.",
        }],
      }]]),
    });
    for await (const _ of agent.streamProtocol(
      { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "go" }] }] },
      { threadId: `sub_clock_${Math.random().toString(36).slice(2)}` },
    )) {
      // Drain.
    }
    const subagentCall = model.requests[1]!;
    expect(String(subagentCall.at(-1)?.content)).toMatch(/^\[Sent: .*\]\nDo the work\.$/);
    expect(subagentCall[0]?.text).toContain(SENT_AT_INSTRUCTIONS);
  });
});
