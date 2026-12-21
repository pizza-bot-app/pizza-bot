/** Guards `streamRun()`: stream-mode chunks for chat and graph runs, cancel, HITL, and parallel delegation. */
import { describe, expect, it } from "vitest";
import { compileGraphSpec, createPizzaBotAgent, type StreamRunChunk } from "@pizza-bot/runtime-langgraph";
import { PIZZA_BOT_AGENT, parseGraphSpec, type AgentCatalog, type RunInput } from "@pizza-bot/core";
import { MemorySaver } from "@langchain/langgraph";
import { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

class ScriptedModel extends BaseChatModel<Record<string, never>> {
  private i = 0;
  calls = 0;
  constructor(
    private readonly script: AIMessage[],
    private readonly gate?: { at: number; entered: () => void; release: Promise<void> },
  ) {
    super({});
  }
  _llmType(): string {
    return "scripted-native-spike";
  }
  override bindTools(): this {
    return this;
  }
  async _generate() {
    const step = this.i++;
    this.calls++;
    if (this.gate && step === this.gate.at) {
      this.gate.entered();
      await this.gate.release;
    }
    const message = this.script[Math.min(step, this.script.length - 1)]!;
    return { generations: [{ message, text: "" }] };
  }
}

function gate(at: number) {
  let entered!: () => void;
  let release!: () => void;
  const enteredP = new Promise<void>((r) => (entered = r));
  const releaseP = new Promise<void>((r) => (release = r));
  return { spec: { at, entered, release: releaseP }, entered: enteredP, release };
}

const mailerAgents: AgentCatalog = new Map([[
  "specialist",
  {
    id: "specialist",
    name: "specialist",
    description: "Handles delegated sends.",
    systemPrompt: "Send the mail.",
    source: "user",
    declaredTools: ["mcp:mailer:send"],
    skills: [],
    interruptOn: { "mcp:mailer:send": { allowedDecisions: ["approve", "reject"] } },
  },
]]);

const delegatedSendScript = () => [
  new AIMessage({
    content: "",
    tool_calls: [{ id: "task-1", name: "task", args: { description: "send", subagent_type: "specialist" }, type: "tool_call" }],
  }),
  new AIMessage({ content: "", tool_calls: [{ id: "send-1", name: "mailer__send", args: {}, type: "tool_call" }] }),
  new AIMessage({ content: "Sent." }),
  new AIMessage({ content: "Delegation completed." }),
];

const sendTool = () =>
  tool(() => "sent", { name: "mailer__send", description: "send", schema: z.object({}) });

const say = (text: string): RunInput => ({ messages: [{ id: "m", role: "user", parts: [{ type: "text", text }] }] });
const approve = (interruptId: string): RunInput => ({ command: { interruptId, decisions: [{ decision: "approve" }] } });
const newThread = (tag: string) => `stream_run_${tag}_${Math.random().toString(36).slice(2)}`;

async function collect(it: AsyncIterable<StreamRunChunk>): Promise<StreamRunChunk[]> {
  const out: StreamRunChunk[] = [];
  for await (const chunk of it) out.push(chunk);
  return out;
}

const rootInterrupts = (chunks: StreamRunChunk[]) =>
  chunks.flatMap(({ namespace, mode, data }) => {
    if (namespace.length > 0 || mode !== "updates" || !data || typeof data !== "object" || !("__interrupt__" in data)) return [];
    return (data as { __interrupt__: Array<{ id: string; value: unknown }> }).__interrupt__;
  });

const lastRootValues = (chunks: StreamRunChunk[]) =>
  chunks.filter((c) => c.namespace.length === 0 && c.mode === "values").at(-1)?.data as
    { messages?: Array<{ content: unknown }> } | undefined;

const lgToolCallId = (data: unknown) => (data as { input?: { lg_tool_call?: { id?: unknown } } }).input?.lg_tool_call?.id;

function mailerAgent() {
  return createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
    model: new ScriptedModel(delegatedSendScript()),
    tools: { "mcp:mailer:send": sendTool() },
    catalog: { mailer: ["send"] },
    agents: mailerAgents,
    checkpointer: new MemorySaver(),
  });
}

describe("streamRun", () => {
  it("drives models through _streamResponseChunks, where the provider adapters apply their fixes", async () => {
    const calls = { chunks: 0, events: 0 };
    class ChunkModel extends ScriptedModel {
      override async *_streamResponseChunks() {
        calls.chunks++;
        yield new ChatGenerationChunk({ text: "Hi.", message: new AIMessageChunk({ content: "Hi." }) });
      }
      override async *_streamChatModelEvents(...args: Parameters<BaseChatModel["_streamChatModelEvents"]>) {
        calls.events++;
        yield* super._streamChatModelEvents(...args);
      }
    }
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ChunkModel([]),
      checkpointer: new MemorySaver(),
    });
    const chunks = await collect(agent.streamRun(say("hi"), { threadId: newThread("chunks") }));
    expect(chunks.some((c) => c.mode === "messages")).toBe(true);
    expect(calls).toEqual({ chunks: 1, events: 0 });
  });

  it("stops an in-flight run on abort and leaves the thread runnable", async () => {
    const g = gate(1);
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([
        new AIMessage({ content: "", tool_calls: [{ id: "ls-1", name: "ls", args: { path: "/" }, type: "tool_call" }] }),
        new AIMessage({ content: "never reached" }),
        new AIMessage({ content: "Second turn." }),
      ], g.spec),
      checkpointer: new MemorySaver(),
    });
    const threadId = newThread("cancel");
    const controller = new AbortController();
    const chunks: StreamRunChunk[] = [];
    const run = (async () => {
      for await (const c of agent.streamRun(say("go"), { threadId, signal: controller.signal })) chunks.push(c);
    })();
    await g.entered;
    const stoppedAt = Date.now();
    controller.abort();
    await expect(run).rejects.toThrow(/abort/i);
    expect(Date.now() - stoppedAt).toBeLessThan(1000);
    expect(chunks.some((c) => c.mode === "tools")).toBe(true);
    g.release();

    const second = await collect(agent.streamRun(say("again"), { threadId }));
    expect(lastRootValues(second)?.messages?.at(-1)?.content).toBe("Second turn.");
  });

  it("pauses on a subagent's approval without a task tool error, then resumes by interrupt id", async () => {
    const agent = await mailerAgent();
    const threadId = newThread("hitl");
    const paused = await collect(agent.streamRun(say("send it"), { threadId }));

    const interrupts = rootInterrupts(paused);
    expect(new Set(interrupts.map((i) => i.id)).size).toBe(1);
    expect(paused.some((c) => c.mode === "tools" && (c.data as { event?: string }).event === "on_tool_error")).toBe(false);
    expect(paused.some((c) => c.namespace.length === 0 && c.mode === "tasks" && lgToolCallId(c.data) === "task-1")).toBe(true);
    expect((await agent.getState(threadId)).awaitingInput).toBe(true);

    const resumed = await collect(agent.streamRun(approve(interrupts[0]!.id), { threadId }));
    expect(lastRootValues(resumed)?.messages?.at(-1)?.content).toBe("Delegation completed.");
  });

  it("rejects a resume naming a stale interrupt id and leaves the approval pending", async () => {
    const agent = await mailerAgent();
    const threadId = newThread("stale");
    const interrupts = rootInterrupts(await collect(agent.streamRun(say("send it"), { threadId })));

    // The SDK treats only this name and reason as a stale answer it reloads past.
    await expect(collect(agent.streamRun(approve("stale-interrupt"), { threadId }))).rejects.toMatchObject({
      name: "UnknownInterruptError",
      reason: "not_pending",
      message: "No pending step has interrupt id stale-interrupt.",
      interruptIds: ["stale-interrupt"],
      pendingIds: [interrupts[0]!.id],
    });
    expect((await agent.getState(threadId)).awaitingInput).toBe(true);

    const resumed = await collect(agent.streamRun(approve(interrupts[0]!.id), { threadId }));
    expect(lastRootValues(resumed)?.messages?.at(-1)?.content).toBe("Delegation completed.");
  });

  it("gives parallel delegations their own task frames and namespaces", async () => {
    const agents: AgentCatalog = new Map([[
      "specialist",
      { id: "specialist", name: "specialist", description: "Answers.", systemPrompt: "Answer.", source: "user", declaredTools: [], skills: [], interruptOn: {} },
    ]]);
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([
        new AIMessage({
          content: "",
          tool_calls: [
            { id: "task-a", name: "task", args: { description: "a", subagent_type: "specialist" }, type: "tool_call" },
            { id: "task-b", name: "task", args: { description: "b", subagent_type: "specialist" }, type: "tool_call" },
          ],
        }),
        new AIMessage({ content: "answer" }),
        new AIMessage({ content: "answer" }),
        new AIMessage({ content: "Both done." }),
      ]),
      agents,
      checkpointer: new MemorySaver(),
    });
    const chunks = await collect(agent.streamRun(say("both"), { threadId: newThread("parallel") }));
    const starts = chunks
      .filter((c) => c.namespace.length === 0 && c.mode === "tasks" && typeof lgToolCallId(c.data) === "string")
      .map((c) => c.data as { id: string; input: { lg_tool_call: { id: string } } });
    expect(starts.map((d) => d.input.lg_tool_call.id).sort()).toEqual(["task-a", "task-b"]);
    const subagentNamespaces = new Set(chunks.filter((c) => c.namespace[0]?.startsWith("tools:")).map((c) => c.namespace[0]));
    expect([...subagentNamespaces].sort()).toEqual(starts.map((d) => `tools:${d.id}`).sort());
  });

  it("streams a graph run's node tasks and pauses on both a nested approval and a human step", async () => {
    const checkpointer = new MemorySaver();
    const runtimeAgent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel(delegatedSendScript()),
      tools: { "mcp:mailer:send": sendTool() },
      catalog: { mailer: ["send"] },
      agents: mailerAgents,
      checkpointer,
    });
    const parsed = parseGraphSpec({
      id: "both",
      name: "Both",
      nodes: [
        { id: "assistant", type: "agent", prompt: "Send it", output: "reply" },
        { id: "ask", type: "human", prompt: "Proceed?", output: "decision" },
      ],
      edges: [
        { from: "start", to: "assistant" },
        { from: "start", to: "ask" },
        { from: "assistant", to: "end" },
        { from: "ask", to: "end" },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const graph = compileGraphSpec(parsed.spec, {
      checkpointer,
      agentFor: async () => runtimeAgent,
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const threadId = newThread("graph");
    const paused = await collect(graph.streamRun({ graphInput: {} }, { threadId }));

    const nodeTasks = paused.filter((c) => c.namespace.length === 0 && c.mode === "tasks").map((c) => (c.data as { name: string }).name);
    expect(new Set(nodeTasks)).toEqual(new Set(["assistant", "ask"]));
    expect(paused.some((c) => c.namespace[0]?.startsWith("assistant:") && c.namespace.some((s) => s.startsWith("tools:")))).toBe(true);
    const pauses = rootInterrupts(paused);
    const kinds = pauses.map((i) => ((i.value as { type?: string }).type === "graph.human" ? "human" : "approval"));
    expect(kinds.sort()).toEqual(["approval", "human"]);

    const approval = pauses.find((i) => (i.value as { type?: string }).type !== "graph.human")!;
    await collect(graph.streamRun(approve(approval.id), { threadId }));
    const state = await graph.getState(threadId);
    expect(state.values).toMatchObject({ reply: "Delegation completed." });
    expect(state.next).toEqual(["ask"]);
  });
});
