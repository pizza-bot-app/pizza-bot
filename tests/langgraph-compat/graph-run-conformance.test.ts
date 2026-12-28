/** Pins the stream-mode chunks a compiled GraphSpec emits, including an agent node's nested approval pause. */
import { describe, expect, it } from "vitest";
import { compileGraphSpec, createPizzaBotAgent, type StreamRunChunk } from "@pizza-bot/runtime-langgraph";
import { PIZZA_BOT_AGENT, parseGraphSpec, type AgentCatalog } from "@pizza-bot/core";
import { MemorySaver } from "@langchain/langgraph";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

class ScriptedModel extends BaseChatModel<Record<string, never>> {
  private i = 0;
  constructor(private readonly script: AIMessage[]) {
    super({});
  }
  _llmType(): string {
    return "scripted-graph-conformance";
  }
  override bindTools(): this {
    return this;
  }
  async _generate() {
    const message = this.script[Math.min(this.i++, this.script.length - 1)]!;
    return { generations: [{ message, text: "" }] };
  }
}

const agents: AgentCatalog = new Map([[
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

const isRootInterrupt = ({ namespace, mode, data }: StreamRunChunk) =>
  namespace.length === 0 && mode === "updates" && !!data && typeof data === "object" && "__interrupt__" in data;

const rootInterrupts = (chunks: StreamRunChunk[]) =>
  chunks.filter(isRootInterrupt).flatMap((c) => (c.data as { __interrupt__: Array<{ id: string; value: unknown }> }).__interrupt__);

describe("compiled GraphSpec run stream (offline)", () => {
  it("nests an agent node under its task namespace and resumes its approval pause", async () => {
    const checkpointer = new MemorySaver();
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([
        new AIMessage({
          content: "",
          tool_calls: [{ id: "task-1", name: "task", args: { description: "send", subagent_type: "specialist" }, type: "tool_call" }],
        }),
        new AIMessage({ content: "", tool_calls: [{ id: "send-1", name: "mailer__send", args: {}, type: "tool_call" }] }),
        new AIMessage({ content: "Sent." }),
        new AIMessage({ content: "Delegation completed." }),
      ]),
      tools: { "mcp:mailer:send": tool(() => "sent", { name: "mailer__send", description: "send", schema: z.object({}) }) },
      catalog: { mailer: ["send"] },
      agents,
      checkpointer,
    });
    const parsed = parseGraphSpec({
      id: "mail",
      name: "Mail",
      nodes: [{ id: "assistant", type: "agent", prompt: "Send {{input.body.what}}", output: "reply" }],
      edges: [{ from: "start", to: "assistant" }, { from: "assistant", to: "end" }],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const graph = compileGraphSpec(parsed.spec, {
      checkpointer,
      agentFor: async () => agent,
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const threadId = `graph_hitl_${Math.random().toString(36).slice(2)}`;

    const paused: StreamRunChunk[] = [];
    for await (const chunk of graph.streamRun({ graphInput: { body: { what: "it" } } }, { threadId })) paused.push(chunk);

    const started = paused.find((c) => c.namespace.length === 0 && c.mode === "tasks" && !("result" in (c.data as object)));
    expect((started?.data as { name?: string } | undefined)?.name).toBe("assistant");
    expect(paused.some((c) => c.namespace.length === 1 && /^assistant:/.test(c.namespace[0]!))).toBe(true);
    // The pause bubbles through three graph levels but reaches the root once.
    const requested = rootInterrupts(paused);
    expect(requested).toHaveLength(1);
    expect(paused.filter((c) => c.namespace.length === 0 && c.mode === "updates").at(-1)).toSatisfy(isRootInterrupt);

    const interruptId = requested[0]!.id;
    for await (const _ of graph.streamRun(
      { command: { interruptId, decisions: [{ decision: "approve" }] } },
      { threadId },
    )) {
      // drain
    }
    const state = await graph.getState(threadId);
    expect(state.values).toMatchObject({ reply: "Delegation completed." });
    expect(state.next).toEqual([]);
  });

  it("resumes an agent node's ask_user question with the typed answer", async () => {
    const checkpointer = new MemorySaver();
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([
        new AIMessage({
          content: "",
          tool_calls: [{ id: "ask-1", name: "ask_user", args: { question: "Which quarter?" }, type: "tool_call" }],
        }),
        new AIMessage({ content: "Q3 report drafted." }),
      ]),
      checkpointer,
    });
    const parsed = parseGraphSpec({
      id: "report",
      name: "Report",
      nodes: [{ id: "assistant", type: "agent", prompt: "Draft the report", output: "reply" }],
      edges: [{ from: "start", to: "assistant" }, { from: "assistant", to: "end" }],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const graph = compileGraphSpec(parsed.spec, {
      checkpointer,
      agentFor: async () => agent,
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const threadId = `graph_ask_${Math.random().toString(36).slice(2)}`;
    const paused: StreamRunChunk[] = [];
    for await (const chunk of graph.streamRun({ graphInput: {} }, { threadId })) paused.push(chunk);
    const [requested] = rootInterrupts(paused);
    expect(requested?.value).toMatchObject({
      actionRequests: [{ name: "ask_user", args: { question: "Which quarter?" } }],
      reviewConfigs: [{ actionName: "ask_user", allowedDecisions: ["respond"] }],
    });

    for await (const _ of graph.streamRun(
      { command: { interruptId: requested!.id, decisions: [{ decision: "respond", message: "Q3" }] } },
      { threadId },
    )) {
      // drain
    }
    const state = await graph.getState(threadId);
    expect(state.values).toMatchObject({ reply: "Q3 report drafted." });
    expect(state.next).toEqual([]);
  });

  it("defers a parallel human step until a sibling agent finishes and resumes only named interrupts", async () => {
    const checkpointer = new MemorySaver();
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([
        new AIMessage({
          content: "",
          tool_calls: [{ id: "task-1", name: "task", args: { description: "send", subagent_type: "specialist" }, type: "tool_call" }],
        }),
        new AIMessage({ content: "", tool_calls: [{ id: "send-1", name: "mailer__send", args: {}, type: "tool_call" }] }),
        new AIMessage({ content: "Sent." }),
        new AIMessage({ content: "Delegation completed." }),
      ]),
      tools: { "mcp:mailer:send": tool(() => "sent", { name: "mailer__send", description: "send", schema: z.object({}) }) },
      catalog: { mailer: ["send"] },
      agents,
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
      agentFor: async () => agent,
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const threadId = `graph_parallel_${Math.random().toString(36).slice(2)}`;
    for await (const _ of graph.streamRun({ graphInput: {} }, { threadId })) {
      // drain
    }
    // `ask` is deferred so sibling work runs (or pauses) first.
    const firstInterrupts = (await graph.getState(threadId)).tasks.flatMap((task) => task.interrupts ?? []);
    const approval = firstInterrupts.find((it) => (it.value as { type?: string }).type !== "graph.human");
    expect(firstInterrupts).toHaveLength(1);
    expect(approval).toBeDefined();

    for await (const _ of graph.streamRun(
      { command: { interruptId: approval!.id, decisions: [{ decision: "approve" }] } },
      { threadId },
    )) {
      // drain
    }
    const state = await graph.getState(threadId);
    expect(state.values).toMatchObject({ reply: "Delegation completed." });
    expect((state.values as { decision?: unknown }).decision).toBeUndefined();
    expect(state.next).toEqual(["ask"]);
    // The finished agent's resolved approval must not resurface as pending.
    const pending = state.tasks.flatMap((task) => task.interrupts ?? []);
    expect(pending.map((it) => (it.value as { type?: string }).type)).toEqual(["graph.human"]);
    await expect((async () => {
      for await (const _ of graph.streamRun(
        { command: { interruptId: approval!.id, decisions: [{ decision: "approve" }] } },
        { threadId },
      )) {
        // drain
      }
    })()).rejects.toMatchObject({
      name: "UnknownInterruptError",
      reason: "not_pending",
      interruptIds: [approval!.id],
      pendingIds: pending.map((it) => it.id),
    });

    // Two parallel human steps pause together and resume independently by interrupt id.
    const parsedHumans = parseGraphSpec({
      id: "two-humans",
      name: "Two Humans",
      nodes: [
        { id: "ask1", type: "human", prompt: "First?", output: "a1" },
        { id: "ask2", type: "human", prompt: "Second?", output: "a2" },
      ],
      edges: [
        { from: "start", to: "ask1" },
        { from: "start", to: "ask2" },
        { from: "ask1", to: "end" },
        { from: "ask2", to: "end" },
      ],
    });
    if (!parsedHumans.ok) throw new Error(parsedHumans.errors.join("; "));
    const twoHumans = compileGraphSpec(parsedHumans.spec, {
      checkpointer: new MemorySaver(),
      agentFor: async () => { throw new Error("unused"); },
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const humansThread = `graph_two_humans_${Math.random().toString(36).slice(2)}`;
    for await (const _ of twoHumans.streamRun({ graphInput: {} }, { threadId: humansThread })) {
      // drain
    }
    const humanInterrupts = (await twoHumans.getState(humansThread)).tasks.flatMap((task) => task.interrupts ?? []);
    expect(humanInterrupts).toHaveLength(2);
    const first = humanInterrupts.find((it) => (it.value as { nodeId?: string }).nodeId === "ask1");
    const second = humanInterrupts.find((it) => (it.value as { nodeId?: string }).nodeId === "ask2");
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    for await (const _ of twoHumans.streamRun(
      { command: { interruptId: first!.id, response: "yes-1" } },
      { threadId: humansThread },
    )) {
      // drain
    }
    const afterFirst = await twoHumans.getState(humansThread);
    expect(afterFirst.values).toMatchObject({ a1: "yes-1" });
    expect((afterFirst.values as { a2?: unknown }).a2).toBeUndefined();
    expect(afterFirst.next).toEqual(["ask2"]);
  });

  it("lets an agent node make more tool calls than the outer graph's recursion limit", async () => {
    const checkpointer = new MemorySaver();
    const toolCalls = Array.from({ length: 20 }, (_, i) => new AIMessage({
      content: "",
      tool_calls: [{ id: `ls-${i}`, name: "ls", args: { path: "/" }, type: "tool_call" }],
    }));
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([...toolCalls, new AIMessage({ content: "Looked around." })]),
      checkpointer,
    });
    const parsed = parseGraphSpec({
      id: "busy",
      name: "Busy",
      nodes: [{ id: "assistant", type: "agent", prompt: "Look around", output: "reply" }],
      edges: [{ from: "start", to: "assistant" }, { from: "assistant", to: "end" }],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const graph = compileGraphSpec(parsed.spec, {
      checkpointer,
      agentFor: async () => agent,
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const threadId = `graph_busy_${Math.random().toString(36).slice(2)}`;
    for await (const _ of graph.streamRun({ graphInput: {} }, { threadId })) {
      // drain
    }
    const state = await graph.getState(threadId);
    expect(state.values).toMatchObject({ reply: "Looked around." });
    expect(state.next).toEqual([]);
  });

  it("pins foreach Send task paths, parallel agent approvals, partial-resume __interrupt__, and join deferral", async () => {
    const checkpointer = new MemorySaver();
    const makeAgent = () =>
      createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
        model: new ScriptedModel([
          new AIMessage({
            content: "",
            tool_calls: [{ id: "task-1", name: "task", args: { description: "send", subagent_type: "specialist" }, type: "tool_call" }],
          }),
          new AIMessage({ content: "", tool_calls: [{ id: "send-1", name: "mailer__send", args: {}, type: "tool_call" }] }),
          new AIMessage({ content: "Sent." }),
          new AIMessage({ content: "Done." }),
        ]),
        tools: { "mcp:mailer:send": tool(() => "sent", { name: "mailer__send", description: "send", schema: z.object({}) }) },
        catalog: { mailer: ["send"] },
        agents,
        checkpointer,
      });
    // One agent instance per item prompt, so a resumed item continues its scripted model
    // rather than resetting to turn 0 (a real cached LangGraphAgent reuses its live model).
    const agentsByPrompt = new Map<string, ReturnType<typeof makeAgent>>();
    const parsed = parseGraphSpec({
      id: "foreach-hitl",
      name: "Foreach HITL",
      nodes: [
        {
          id: "send_each",
          type: "foreach",
          items: "input.items",
          as: "item",
          do: { type: "agent", prompt: "Send {{item.subject}}" },
          attach: "reply",
          output: "sent",
        },
        { id: "side", type: "transform", set: { noted: true } },
        { id: "done", type: "join" },
        { id: "wrap", type: "transform", set: { final: "{{sent}}" } },
      ],
      edges: [
        { from: "start", to: "send_each" },
        { from: "start", to: "side" },
        { from: "send_each", to: "done" },
        { from: "side", to: "done" },
        { from: "done", to: "wrap" },
        { from: "wrap", to: "end" },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const graph = compileGraphSpec(parsed.spec, {
      checkpointer,
      agentFor: async () => ({
        runAsNode: async (prompt, config) => {
          let built = agentsByPrompt.get(prompt);
          if (!built) {
            built = makeAgent();
            agentsByPrompt.set(prompt, built);
          }
          return (await built).runAsNode(prompt, config);
        },
      }),
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const threadId = `graph_foreach_hitl_${Math.random().toString(36).slice(2)}`;

    const paused: StreamRunChunk[] = [];
    for await (const chunk of graph.streamRun(
      { graphInput: { items: [{ subject: "Alpha" }, { subject: "Beta" }] } },
      { threadId },
    )) paused.push(chunk);

    const state1 = await graph.getState(threadId);
    const itemTasks = (state1.tasks ?? []).filter((t) => t.name === "send_each.item");
    expect(itemTasks).toHaveLength(2);
    // Pin LangGraph's Send task path shape so reload UI can recover the item index.
    expect(itemTasks.map((t) => t.path)).toEqual([
      ["__pregel_push", 0, false],
      ["__pregel_push", 1, false],
    ]);
    const pending1 = itemTasks.flatMap((t) => t.interrupts);
    expect(pending1).toHaveLength(2);

    // Resuming only the first item must still emit a root __interrupt__ for the second item.
    const partialResume: StreamRunChunk[] = [];
    for await (const chunk of graph.streamRun(
      { command: { interruptId: pending1[0]!.id, decisions: [{ decision: "approve" }] } },
      { threadId },
    )) partialResume.push(chunk);

    const remainingRoot = rootInterrupts(partialResume);
    expect(remainingRoot.map((it) => it.id)).toEqual([pending1[1]!.id]);
    const state2 = await graph.getState(threadId);
    expect(state2.interrupts?.map((it) => it.id)).toEqual([pending1[1]!.id]);

    // Resuming the second item completes foreach, releases join once, and reaches wrap.
    for await (const _ of graph.streamRun(
      { command: { interruptId: pending1[1]!.id, decisions: [{ decision: "approve" }] } },
      { threadId },
    )) {
      // drain
    }
    const finalState = await graph.getState(threadId);
    expect(finalState.next).toEqual([]);
    expect(finalState.values).toMatchObject({
      noted: true,
      sent: [
        { subject: "Alpha", reply: "Done." },
        { subject: "Beta", reply: "Done." },
      ],
      final: [
        { subject: "Alpha", reply: "Done." },
        { subject: "Beta", reply: "Done." },
      ],
    });
  });
});
