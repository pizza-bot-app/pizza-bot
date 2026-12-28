import { describe, expect, it } from "vitest";
import { Annotation, Command, END, MemorySaver, START, StateGraph, interrupt } from "@langchain/langgraph";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { RunnableLambda } from "@langchain/core/runnables";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";
import { parseGraphSpec, type DecisionRequest, type GraphSpec, type RunInput, type Todo, type TodoAccess } from "@pizza-bot/core";
import { compileGraphSpec, type GraphRuntimeDeps } from "./graph-compiler.js";
import { graphTodoTools } from "./todo-tools.js";
import type { StreamRunChunk } from "./stream-run.js";

class EchoModel extends BaseChatModel<Record<string, never>> {
  readonly prompts: string[] = [];
  _llmType(): string {
    return "echo";
  }
  async _generate(messages: Array<{ content: unknown }>) {
    const text = String(messages.at(-1)?.content ?? "");
    this.prompts.push(text);
    const message = new AIMessage({ content: `echo:${text}` });
    return { generations: [{ message, text: message.content as string }] };
  }
}

function spec(raw: unknown): GraphSpec {
  const parsed = parseGraphSpec(raw);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.spec;
}

const triage = spec({
  id: "triage",
  name: "Triage",
  nodes: [
    { id: "prep", type: "transform", set: { who: "{{input.body.user}}", n: "{{input.body.n}}" } },
    { id: "lookup", type: "tool", tool: "mcp:crm:lookup", args: { user: "{{who}}" }, output: "account" },
    {
      id: "route",
      type: "branch",
      cases: [{ when: { path: "account.tier", op: "eq", value: "gold" }, to: "ask" }],
      default: "summarize",
    },
    { id: "ask", type: "human", prompt: "Escalate {{who}}?", output: "decision" },
    { id: "summarize", type: "llm", prompt: "Summarize {{who}} {{decision}}", output: "summary" },
  ],
  edges: [
    { from: "start", to: "prep" },
    { from: "prep", to: "lookup" },
    { from: "lookup", to: "route" },
    { from: "ask", to: "summarize" },
    { from: "summarize", to: "end" },
  ],
});

function harness(tier: string) {
  const model = new EchoModel({});
  const lookups: unknown[] = [];
  const lookup = tool(
    async (args) => {
      lookups.push(args);
      return JSON.stringify({ tier });
    },
    { name: "crm__lookup", description: "lookup", schema: z.object({ user: z.string() }) },
  );
  const deps: GraphRuntimeDeps = {
    checkpointer: new MemorySaver(),
    agentFor: async () => ({ runAsNode: async (prompt) => `agent:${prompt}` }),
    modelFor: async () => model,
    decisionModelFor: async () => { throw new Error("unused"); },
    tool: (ref) => (ref === "mcp:crm:lookup" ? lookup : undefined),
  };
  const graph = compileGraphSpec(triage, deps);
  const threadId = `graph_${Math.random().toString(36).slice(2)}`;
  const run = async (input: RunInput) => {
    const events: StreamRunChunk[] = [];
    for await (const ev of graph.streamRun(input, { threadId })) events.push(ev);
    return events;
  };
  return { graph, model, lookups, threadId, run };
}

const finishedNodes = (events: StreamRunChunk[]) =>
  events
    .filter((e) => e.mode === "tasks" && e.namespace.length === 0)
    .map((e) => e.data as { name: string; result?: unknown })
    .filter((d) => "result" in d)
    .map((d) => d.name);

const requestedInputs = (events: StreamRunChunk[]) =>
  events.flatMap(({ namespace, mode, data }) =>
    namespace.length === 0 && mode === "updates" && data && typeof data === "object" && "__interrupt__" in data
      ? (data as { __interrupt__: Array<{ id: string; value: unknown }> }).__interrupt__.map((it) => ({
          interrupt_id: it.id,
          payload: it.value,
        }))
      : [],
  );

describe("compileGraphSpec", () => {
  it("runs a deterministic path with templated tool args and reports each node on the tasks channel", async () => {
    const h = harness("silver");
    const events = await h.run({ graphInput: { body: { user: "ada", n: 2 } } });

    expect(finishedNodes(events)).toEqual(["prep", "lookup", "route", "summarize"]);
    expect(h.lookups).toEqual([{ user: "ada" }]);
    const state = await h.graph.getState(h.threadId);
    expect(state.values).toMatchObject({
      input: { body: { user: "ada", n: 2 } },
      who: "ada",
      n: 2,
      account: { tier: "silver" },
      summary: "echo:Summarize ada ",
    });
  });

  it("pauses at a human node, continues from the checkpoint, and resumes with the response", async () => {
    const h = harness("gold");
    const paused = await h.run({ graphInput: { body: { user: "bo" } } });
    const requested = requestedInputs(paused);
    expect(requested).toHaveLength(1);
    const data = requested[0]!;
    expect(data.payload).toEqual({ type: "graph.human", nodeId: "ask", prompt: "Escalate bo?" });

    // A crashed or cancelled run continues where the checkpoint left off.
    const continued = await h.run({ graphInput: { body: { user: "bo" } }, continueFromCheckpoint: true });
    expect(requestedInputs(continued).length > 0).toBe(true);
    expect(h.lookups).toHaveLength(1);

    await expect(h.run({ command: { interruptId: data.interrupt_id, decisions: [{ decision: "approve" }] } }))
      .rejects.toThrow("takes a response, not an approval decision");
    const both = { interruptId: data.interrupt_id, response: "yes", decisions: [{ decision: "approve" as const }] };
    await expect(h.run({ command: both })).rejects.toThrow("takes a response, not an approval decision");
    await expect(h.run({ command: { interruptId: "bogus", decisions: [{ decision: "approve" }] } }))
      .rejects.toThrow("No pending step has interrupt id bogus");
    await expect(h.run({ command: { interruptId: "bogus", response: "yes" } })).rejects.toMatchObject({
      name: "UnknownInterruptError",
      reason: "not_pending",
      message: "No pending step has interrupt id bogus.",
      interruptIds: ["bogus"],
      pendingIds: [data.interrupt_id],
    });
    expect((await h.graph.getState(h.threadId)).next).toEqual(["ask"]);

    const resumed = await h.run({ command: { interruptId: data.interrupt_id, response: "yes" } });
    expect(finishedNodes(resumed)).toEqual(["ask", "summarize"]);
    const state = await h.graph.getState(h.threadId);
    expect(state.values).toMatchObject({ decision: "yes", summary: "echo:Summarize bo yes" });
    expect(state.next).toEqual([]);
  });

  it("starts from the seed when asked to continue a thread that has no checkpoint", async () => {
    const h = harness("silver");
    const events = await h.run({ graphInput: { body: { user: "cy" } }, continueFromCheckpoint: true });
    expect(finishedNodes(events)).toEqual(["prep", "lookup", "route", "summarize"]);
    expect(h.lookups).toEqual([{ user: "cy" }]);
  });

  it("fails the run when a tool node's tool is not connected", async () => {
    const graph = compileGraphSpec(
      spec({
        id: "broken",
        name: "Broken",
        nodes: [{ id: "call", type: "tool", tool: "mcp:gone:x", output: "out" }],
        edges: [{ from: "start", to: "call" }, { from: "call", to: "end" }],
      }),
      {
        agentFor: async () => ({ runAsNode: async () => "" }),
        modelFor: async () => new EchoModel({}),
        decisionModelFor: async () => { throw new Error("unused"); },
        tool: () => undefined,
      },
    );
    const drain = async () => {
      for await (const _ of graph.streamRun({ graphInput: {} }, { threadId: "broken" })) {
        // drain
      }
    };
    await expect(drain()).rejects.toThrow("Tool mcp:gone:x is not connected.");
  });

  it("runs the agent an agent node names, on the node's model", async () => {
    const asked: Array<[string | undefined, string | undefined]> = [];
    const graph = compileGraphSpec(
      spec({
        id: "named",
        name: "Named",
        nodes: [{ id: "research", type: "agent", prompt: "Find fares", agentId: "researcher", model: "m1", output: "found" }],
        edges: [{ from: "start", to: "research" }, { from: "research", to: "end" }],
      }),
      {
        checkpointer: new MemorySaver(),
        agentFor: async (modelId, agentId) => {
          asked.push([modelId, agentId]);
          return { runAsNode: async (prompt) => `${agentId}:${prompt}` };
        },
        modelFor: async () => new EchoModel({}),
        decisionModelFor: async () => { throw new Error("unused"); },
        tool: () => undefined,
      },
    );
    for await (const _ of graph.streamRun({ graphInput: {} }, { threadId: "named" })) {
      // drain
    }
    expect(asked).toEqual([["m1", "researcher"]]);
    expect((await graph.getState("named")).values).toMatchObject({ found: "researcher:Find fares" });
  });

  it("ranks with structured output and resumes a choice step with validated indexes", async () => {
    const ranked = { summary: "Two things", items: [{ label: "Reply to Ada" }, "Book the room", { id: 3 }] };
    const schemas: unknown[] = [];
    class StructuredModel extends EchoModel {
      override withStructuredOutput(schema: unknown) {
        schemas.push(schema);
        return RunnableLambda.from(async () => ranked) as never;
      }
    }
    const pick = spec({
      id: "pick",
      name: "Pick",
      nodes: [
        { id: "rank", type: "llm", prompt: "Rank", schema: { type: "object" }, output: "ranked" },
        { id: "review", type: "human", prompt: "{{ranked.summary}}", choices: "ranked.items", multiple: true, output: "picks" },
        {
          id: "any",
          type: "branch",
          cases: [{ when: { path: "picks.picked", op: "empty" }, to: "end" }],
          default: "file",
        },
        { id: "file", type: "transform", set: { filed: "{{picks.picked}}" } },
      ],
      edges: [
        { from: "start", to: "rank" },
        { from: "rank", to: "review" },
        { from: "review", to: "any" },
        { from: "file", to: "end" },
      ],
    });
    const graph = compileGraphSpec(pick, {
      checkpointer: new MemorySaver(),
      agentFor: async () => { throw new Error("unused"); },
      modelFor: async () => new StructuredModel({}),
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const run = async (threadId: string, input: RunInput) => {
      const events: StreamRunChunk[] = [];
      for await (const ev of graph.streamRun(input, { threadId })) events.push(ev);
      return events;
    };
    const start = async (threadId: string) => {
      const paused = await run(threadId, { graphInput: {} });
      return requestedInputs(paused)[0]!;
    };

    const first = await start("pick-some");
    expect(schemas).toEqual([{ type: "object" }]);
    expect(first.payload).toEqual({
      type: "graph.human",
      nodeId: "review",
      prompt: "Two things",
      choices: ["Reply to Ada", "Book the room", '{"id":3}'],
      multiple: true,
    });
    const answer = (response: unknown) => run("pick-some", { command: { interruptId: first.interrupt_id, response } });
    await expect(answer("1, 2")).rejects.toThrow("expected { picked, note? }");
    await expect(answer({ picked: [3] })).rejects.toThrow("picked must hold indexes from 0 to 2");
    await expect(answer({ picked: [0, 0] })).rejects.toThrow("picked repeats a choice");
    await expect(answer({ picked: [0], note: 7 })).rejects.toThrow("note must be text");
    await answer({ picked: [2, 0], note: "Ada first" });
    expect((await graph.getState("pick-some")).values).toMatchObject({
      picks: { picked: [{ id: 3 }, { label: "Reply to Ada" }], note: "Ada first" },
      filed: [{ id: 3 }, { label: "Reply to Ada" }],
    });

    const second = await start("pick-none");
    await run("pick-none", { command: { interruptId: second.interrupt_id, response: { picked: [] } } });
    const skipped = await graph.getState("pick-none");
    expect(skipped.values).toMatchObject({ picks: { picked: [] } });
    expect((skipped.values as { filed?: unknown }).filed).toBeUndefined();
  });

  it("allows one choice unless the step is multiple, and fails when choices are not a list", async () => {
    const single = (items: unknown) => compileGraphSpec(spec({
      id: "one",
      name: "One",
      nodes: [
        { id: "seed", type: "transform", set: { options: items } },
        { id: "ask", type: "human", prompt: "Which?", choices: "options", output: "choice" },
      ],
      edges: [{ from: "start", to: "seed" }, { from: "seed", to: "ask" }, { from: "ask", to: "end" }],
    }), {
      checkpointer: new MemorySaver(),
      agentFor: async () => { throw new Error("unused"); },
      modelFor: async () => { throw new Error("unused"); },
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: () => undefined,
    });
    const drain = async (graph: ReturnType<typeof compileGraphSpec>, threadId: string, input: RunInput) => {
      const events: StreamRunChunk[] = [];
      for await (const ev of graph.streamRun(input, { threadId })) events.push(ev);
      return events;
    };

    const graph = single(["a", "b"]);
    const paused = await drain(graph, "one", { graphInput: {} });
    const { interrupt_id: interruptId } = requestedInputs(paused)[0]!;
    await expect(drain(graph, "one", { command: { interruptId, response: { picked: [0, 1] } } }))
      .rejects.toThrow("this step takes at most one choice");
    await drain(graph, "one", { command: { interruptId, response: { picked: [1] } } });
    expect((await graph.getState("one")).values).toMatchObject({ choice: { picked: ["b"] } });

    await expect(drain(single("a, b"), "bad", { graphInput: {} }))
      .rejects.toThrow("Human step ask takes choices from options, which is not a list.");
  });

  describe("decide nodes", () => {
    const routing = spec({
      id: "decide-route",
      name: "Decide route",
      nodes: [
        {
          id: "judge",
          type: "decide",
          model: "local:lev",
          state: "{{input.body}}",
          questions: {
            urgent: { type: "noul", instructions: "Is {{input.body.from}} reporting an outage?" },
            team: { type: "choice", instructions: "Which team?", criteria: { billing: "payments", technical: "bugs" } },
          },
          output: "triage",
        },
        {
          id: "route",
          type: "branch",
          cases: [{ when: { path: "triage.urgent.noul", op: "gte", value: 0.8 }, to: "page" }],
          default: "end",
        },
        { id: "page", type: "transform", set: { paged: "{{triage.team.choice}}" } },
      ],
      edges: [
        { from: "start", to: "judge" },
        { from: "judge", to: "route" },
        { from: "page", to: "end" },
      ],
    });

    function decideHarness(noul: number) {
      const requests: DecisionRequest[] = [];
      const models: string[] = [];
      const graph = compileGraphSpec(routing, {
        checkpointer: new MemorySaver(),
        agentFor: async () => { throw new Error("unused"); },
        modelFor: async () => { throw new Error("unused"); },
        decisionModelFor: async (modelId) => {
          models.push(modelId);
          return {
            model: "lev",
            decide: async (request) => {
              requests.push(request);
              return {
                model: "lev",
                answers: {
                  urgent: { type: "noul", noul },
                  team: { type: "choice", choice: "technical", probabilities: { billing: 0.1, technical: 0.9 }, confidence: 0.8 },
                },
              };
            },
          };
        },
        tool: () => undefined,
      });
      const threadId = `graph_${Math.random().toString(36).slice(2)}`;
      return { graph, requests, models, threadId };
    }

    it("judges the templated state and routes on the answers", async () => {
      const h = decideHarness(0.95);
      const body = { from: "ada", text: "Checkout is down" };
      for await (const _ of h.graph.streamRun({ graphInput: { body } }, { threadId: h.threadId })) { /* drain */ }

      expect(h.models).toEqual(["local:lev"]);
      expect(h.requests).toEqual([{
        state: body,
        questions: {
          urgent: { type: "noul", instructions: "Is ada reporting an outage?" },
          team: { type: "choice", instructions: "Which team?", criteria: { billing: "payments", technical: "bugs" } },
        },
      }]);
      const state = await h.graph.getState(h.threadId);
      expect(state.values).toMatchObject({ triage: { urgent: { noul: 0.95 } }, paged: "technical" });
    });

    it("takes the default path below the threshold", async () => {
      const h = decideHarness(0.3);
      for await (const _ of h.graph.streamRun({ graphInput: { body: { from: "bo" } } }, { threadId: h.threadId })) { /* drain */ }
      const state = await h.graph.getState(h.threadId);
      expect(state.values.paged).toBeUndefined();
    });
  });


  describe("decide question templates", () => {
    async function rendered(questions: Record<string, unknown>) {
      const requests: DecisionRequest[] = [];
      const graph = compileGraphSpec(spec({
        id: "templated",
        name: "Templated",
        nodes: [{ id: "judge", type: "decide", model: "local:lev", state: "{{input}}", questions, output: "answers" }],
        edges: [{ from: "start", to: "judge" }, { from: "judge", to: "end" }],
      }), {
        agentFor: async () => { throw new Error("unused"); },
        modelFor: async () => { throw new Error("unused"); },
        decisionModelFor: async () => ({
          model: "lev",
          decide: async (request) => {
            requests.push(request);
            return { model: "lev", answers: {} };
          },
        }),
        tool: () => undefined,
      });
      const threadId = `graph_${Math.random().toString(36).slice(2)}`;
      for await (const _ of graph.streamRun({ graphInput: { text: "hi" } }, { threadId })) { /* drain */ }
      return requests[0]?.questions;
    }

    it("renders instructions as text and drops or nulls criteria whose placeholder is missing", async () => {
      await expect(rendered({
        urgent: { type: "noul", instructions: "{{input.missing}}", criteria: { true: "{{input.missing}}", false: "calm" } },
        team: { type: "choice", instructions: "Team?", criteria: { billing: "{{input.missing}}", other: "{{input.text}}" } },
      })).resolves.toEqual({
        urgent: { type: "noul", instructions: "", criteria: { false: "calm" } },
        team: { type: "choice", instructions: "Team?", criteria: { billing: null, other: "hi" } },
      });
    });

    it("fails the step when a score level renders empty", async () => {
      await expect(rendered({
        severity: { type: "score", instructions: "How bad?", criteria: ["low", "{{input.missing}}"] },
      })).rejects.toThrow("Decision step judge question severity: score level 2 rendered empty.");
    });
  });

  describe("join nodes", () => {
    const baseDeps = (tools: Record<string, StructuredToolInterface> = {}): GraphRuntimeDeps => ({
      checkpointer: new MemorySaver(),
      agentFor: async () => { throw new Error("unused"); },
      modelFor: async () => new EchoModel({}),
      decisionModelFor: async () => { throw new Error("unused"); },
      tool: (ref) => tools[ref],
    });

    async function drain(graph: ReturnType<typeof compileGraphSpec>, threadId: string, input: RunInput) {
      const events: StreamRunChunk[] = [];
      for await (const ev of graph.streamRun(input, { threadId })) events.push(ev);
      return events;
    }

    it("waits for parallel paths of different lengths and runs downstream once", async () => {
      const seen: unknown[] = [];
      const meet = tool(
        async (args) => {
          seen.push(args);
          return JSON.stringify(args);
        },
        { name: "meet", description: "meet", schema: z.object({ a: z.unknown(), c: z.unknown() }) },
      );
      const graph = compileGraphSpec(
        spec({
          id: "join-lengths",
          name: "Join lengths",
          nodes: [
            { id: "a", type: "transform", set: { av: 1 } },
            { id: "b", type: "transform", set: { bv: 2 } },
            { id: "c", type: "transform", set: { cv: 3 } },
            { id: "both", type: "join" },
            { id: "meet", type: "tool", tool: "mcp:t:meet", args: { a: "{{av}}", c: "{{cv}}" }, output: "res" },
          ],
          edges: [
            { from: "start", to: "a" },
            { from: "start", to: "b" },
            { from: "a", to: "both" },
            { from: "b", to: "c" },
            { from: "c", to: "both" },
            { from: "both", to: "meet" },
            { from: "meet", to: "end" },
          ],
        }),
        baseDeps({ "mcp:t:meet": meet }),
      );
      await drain(graph, "join-lengths", { graphInput: {} });
      expect(seen).toEqual([{ a: 1, c: 3 }]);
    });

    it("continues once when a branch skips one parallel path", async () => {
      let calls = 0;
      const done = tool(async () => String(++calls), { name: "done", description: "done", schema: z.object({}) });
      const graph = compileGraphSpec(
        spec({
          id: "join-skip",
          name: "Join skip",
          nodes: [
            { id: "a", type: "transform", set: { av: 1 } },
            {
              id: "maybe",
              type: "branch",
              cases: [{ when: { path: "input.runB", op: "truthy" }, to: "b" }],
              default: "both",
            },
            { id: "b", type: "transform", set: { bv: 2 } },
            { id: "both", type: "join" },
            { id: "finish", type: "tool", tool: "mcp:t:done", output: "count" },
          ],
          edges: [
            { from: "start", to: "a" },
            { from: "start", to: "maybe" },
            { from: "a", to: "both" },
            { from: "b", to: "both" },
            { from: "both", to: "finish" },
            { from: "finish", to: "end" },
          ],
        }),
        baseDeps({ "mcp:t:done": done }),
      );
      await drain(graph, "join-skip", { graphInput: { runB: false } });
      expect(calls).toBe(1);
      expect((await graph.getState("join-skip")).values).toMatchObject({ av: 1, count: 1 });
    });

    it("holds later joins until earlier chained and back-to-back joins complete", async () => {
      const order: string[] = [];
      const mark = (name: string) =>
        tool(
          async () => {
            order.push(name);
            return name;
          },
          { name, description: name, schema: z.object({}) },
        );
      const graph = compileGraphSpec(
        spec({
          id: "join-chained",
          name: "Join chained",
          nodes: [
            { id: "a", type: "tool", tool: "mcp:t:a", output: "oa" },
            { id: "b", type: "tool", tool: "mcp:t:b", output: "ob" },
            { id: "c", type: "tool", tool: "mcp:t:c", output: "oc" },
            { id: "d", type: "tool", tool: "mcp:t:d", output: "od" },
            { id: "j1", type: "join" },
            { id: "e", type: "tool", tool: "mcp:t:e", output: "oe" },
            { id: "j2", type: "join" },
            { id: "f", type: "tool", tool: "mcp:t:f", output: "of" },
          ],
          edges: [
            { from: "start", to: "a" },
            { from: "start", to: "b" },
            { from: "start", to: "d" },
            { from: "a", to: "j1" },
            { from: "b", to: "c" },
            { from: "c", to: "j1" },
            { from: "j1", to: "e" },
            { from: "e", to: "j2" },
            { from: "d", to: "j2" },
            { from: "j2", to: "f" },
            { from: "f", to: "end" },
          ],
        }),
        baseDeps({
          "mcp:t:a": mark("a"),
          "mcp:t:b": mark("b"),
          "mcp:t:c": mark("c"),
          "mcp:t:d": mark("d"),
          "mcp:t:e": mark("e"),
          "mcp:t:f": mark("f"),
        }),
      );
      await drain(graph, "join-chained", { graphInput: {} });
      expect(order.filter((x) => x === "e")).toHaveLength(1);
      expect(order.filter((x) => x === "f")).toHaveLength(1);
      expect(order.indexOf("c")).toBeLessThan(order.indexOf("e"));
      expect(order.indexOf("e")).toBeLessThan(order.indexOf("f"));
      expect(order.indexOf("d")).toBeLessThan(order.indexOf("f"));

      // Back-to-back joins (j1 -> j2 directly)
      order.length = 0;
      const backToBack = compileGraphSpec(
        spec({
          id: "join-b2b",
          name: "Join b2b",
          nodes: [
            { id: "a", type: "tool", tool: "mcp:t:a", output: "oa" },
            { id: "b", type: "tool", tool: "mcp:t:b", output: "ob" },
            { id: "c", type: "tool", tool: "mcp:t:c", output: "oc" },
            { id: "d", type: "tool", tool: "mcp:t:d", output: "od" },
            { id: "j1", type: "join" },
            { id: "j2", type: "join" },
            { id: "f", type: "tool", tool: "mcp:t:f", output: "of" },
          ],
          edges: [
            { from: "start", to: "a" },
            { from: "start", to: "b" },
            { from: "start", to: "d" },
            { from: "a", to: "j1" },
            { from: "b", to: "c" },
            { from: "c", to: "j1" },
            { from: "j1", to: "j2" },
            { from: "d", to: "j2" },
            { from: "j2", to: "f" },
            { from: "f", to: "end" },
          ],
        }),
        baseDeps({
          "mcp:t:a": mark("a"),
          "mcp:t:b": mark("b"),
          "mcp:t:c": mark("c"),
          "mcp:t:d": mark("d"),
          "mcp:t:f": mark("f"),
        }),
      );
      await drain(backToBack, "join-b2b", { graphInput: {} });
      expect(order.filter((x) => x === "f")).toHaveLength(1);
    });

    it("runs once per pass inside a loop", async () => {
      let pass = 0;
      const inc = tool(async () => JSON.stringify({ n: ++pass }), { name: "inc", description: "inc", schema: z.object({}) });
      const graph = compileGraphSpec(
        spec({
          id: "join-loop",
          name: "Join loop",
          nodes: [
            { id: "fork", type: "transform", set: { started: true } },
            { id: "a", type: "transform", set: { av: 1 } },
            { id: "b", type: "transform", set: { bv: 2 } },
            { id: "j", type: "join" },
            { id: "tick", type: "tool", tool: "mcp:t:inc", output: "counter" },
            {
              id: "again",
              type: "branch",
              cases: [{ when: { path: "counter.n", op: "lt", value: 3 }, to: "fork" }],
              default: "end",
            },
          ],
          edges: [
            { from: "start", to: "fork" },
            { from: "fork", to: "a" },
            { from: "fork", to: "b" },
            { from: "a", to: "j" },
            { from: "b", to: "j" },
            { from: "j", to: "tick" },
            { from: "tick", to: "again" },
          ],
        }),
        baseDeps({ "mcp:t:inc": inc }),
      );
      await drain(graph, "join-loop", { graphInput: {} });
      expect(pass).toBe(3);
    });

    it("does not release a waiting join early when a parallel foreach dispatches Send packets", async () => {
      const seen: unknown[] = [];
      const meet = tool(
        async (args) => {
          seen.push(args);
          return JSON.stringify(args);
        },
        { name: "meet", description: "meet", schema: z.object({ a: z.unknown(), out: z.unknown() }) },
      );
      const step = tool(
        async ({ v }: { v: string }) => `done:${v}`,
        { name: "step", description: "step", schema: z.object({ v: z.string() }) },
      );
      const graph = compileGraphSpec(
        spec({
          id: "join-foreach-dispatch",
          name: "Join Foreach Dispatch",
          nodes: [
            { id: "a", type: "transform", set: { av: 1 } },
            { id: "x", type: "transform", set: { items: ["one", "two", "three"] } },
            {
              id: "each",
              type: "foreach",
              items: "items",
              as: "v",
              do: { type: "tool", tool: "mcp:t:step", args: { v: "{{v}}" } },
              output: "out",
            },
            { id: "both", type: "join" },
            { id: "meet", type: "tool", tool: "mcp:t:meet", args: { a: "{{av}}", out: "{{out}}" }, output: "res" },
          ],
          edges: [
            { from: "start", to: "a" },
            { from: "start", to: "x" },
            { from: "a", to: "both" },
            { from: "x", to: "each" },
            { from: "each", to: "both" },
            { from: "both", to: "meet" },
            { from: "meet", to: "end" },
          ],
        }),
        baseDeps({ "mcp:t:meet": meet, "mcp:t:step": step }),
      );
      await drain(graph, "jfd-1", { graphInput: {} });
      expect(seen).toEqual([
        {
          a: 1,
          out: [
            { item: "one", value: "done:one" },
            { item: "two", value: "done:two" },
            { item: "three", value: "done:three" },
          ],
        },
      ]);

      // Same shape with pausing agent items + concurrency: 1.
      const seenPaused: unknown[] = [];
      const meetPaused = tool(
        async (args) => {
          seenPaused.push(args);
          return JSON.stringify(args);
        },
        { name: "meet", description: "meet", schema: z.object({ a: z.unknown(), out: z.unknown() }) },
      );
      const pausedGraph = compileGraphSpec(
        spec({
          id: "join-foreach-pause",
          name: "Join Foreach Pause",
          nodes: [
            { id: "a", type: "transform", set: { av: 1 } },
            { id: "x", type: "transform", set: { items: ["alpha", "beta"] } },
            {
              id: "each",
              type: "foreach",
              items: "items",
              as: "v",
              do: { type: "agent", prompt: "Handle {{v}}" },
              concurrency: 1,
              output: "out",
            },
            { id: "both", type: "join" },
            { id: "meet", type: "tool", tool: "mcp:t:meet", args: { a: "{{av}}", out: "{{out}}" }, output: "res" },
          ],
          edges: [
            { from: "start", to: "a" },
            { from: "start", to: "x" },
            { from: "a", to: "both" },
            { from: "x", to: "each" },
            { from: "each", to: "both" },
            { from: "both", to: "meet" },
            { from: "meet", to: "end" },
          ],
        }),
        {
          checkpointer: new MemorySaver(),
          agentFor: async () => ({
            runAsNode: async (prompt) => String(interrupt({ type: "custom.ask", prompt })),
          }),
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: (ref) => (ref === "mcp:t:meet" ? meetPaused : undefined),
        },
      );
      await drain(pausedGraph, "jfp-1", { graphInput: {} });
      expect(seenPaused).toEqual([]);
      const pausedState = await pausedGraph.getState("jfp-1");
      expect(pausedState.interrupts).toHaveLength(2);
      for (const it of pausedState.interrupts ?? []) {
        await drain(pausedGraph, "jfp-1", {
          command: { interruptId: it.id, response: `ok:${(it.value as { prompt: string }).prompt}` },
        });
      }
      expect(seenPaused).toEqual([
        {
          a: 1,
          out: [
            { item: "alpha", value: "ok:Handle alpha" },
            { item: "beta", value: "ok:Handle beta" },
          ],
        },
      ]);
    });
  });

  describe("foreach nodes", () => {
    async function drain(graph: ReturnType<typeof compileGraphSpec>, threadId: string, input: RunInput) {
      const events: StreamRunChunk[] = [];
      for await (const ev of graph.streamRun(input, { threadId })) events.push(ev);
      return events;
    }

    it("keeps item order regardless of finish order, supports attach, and handles empty/non-list/over-limit", async () => {
      const slow = tool(
        async ({ v, delay }: { v: string; delay: number }) => {
          await new Promise((r) => setTimeout(r, delay));
          return `done:${v}`;
        },
        { name: "slow", description: "slow", schema: z.object({ v: z.string(), delay: z.number() }) },
      );
      const deps: GraphRuntimeDeps = {
        checkpointer: new MemorySaver(),
        agentFor: async () => { throw new Error("unused"); },
        modelFor: async () => new EchoModel({}),
        decisionModelFor: async () => { throw new Error("unused"); },
        tool: (ref) => (ref === "mcp:t:slow" ? slow : undefined),
      };
      const reverseGraph = compileGraphSpec(
        spec({
          id: "order",
          name: "Order",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "entry",
              do: { type: "tool", tool: "mcp:t:slow", args: { v: "{{entry.name}}", delay: "{{entry.delay}}" } },
              attach: "result",
              maxItems: 3,
              output: "out",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        deps,
      );
      await drain(reverseGraph, "order-1", {
        graphInput: {
          items: [
            { name: "first", delay: 30 },
            { name: "second", delay: 15 },
            { name: "third", delay: 1 },
          ],
        },
      });
      expect((await reverseGraph.getState("order-1")).values.out).toEqual([
        { name: "first", delay: 30, result: "done:first" },
        { name: "second", delay: 15, result: "done:second" },
        { name: "third", delay: 1, result: "done:third" },
      ]);

      // Empty list stores [] and continues into a join.
      const emptyJoin = compileGraphSpec(
        spec({
          id: "empty-join",
          name: "Empty join",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "entry",
              do: { type: "tool", tool: "mcp:t:slow", args: { v: "{{entry.name}}", delay: 1 } },
              output: "out",
            },
            { id: "other", type: "transform", set: { side: "ok" } },
            { id: "both", type: "join" },
            { id: "finish", type: "transform", set: { final: "{{out}}" } },
          ],
          edges: [
            { from: "start", to: "each" },
            { from: "start", to: "other" },
            { from: "each", to: "both" },
            { from: "other", to: "both" },
            { from: "both", to: "finish" },
            { from: "finish", to: "end" },
          ],
        }),
        deps,
      );
      await drain(emptyJoin, "empty-1", { graphInput: { items: [] } });
      expect((await emptyJoin.getState("empty-1")).values).toMatchObject({ out: [], side: "ok", final: [] });

      // Non-list and over-limit fail before running any item.
      await expect(drain(reverseGraph, "bad-list", { graphInput: { items: "nope" } }))
        .rejects.toThrow("which is not a list");
      await expect(drain(reverseGraph, "too-many", { graphInput: { items: [1, 2, 3, 4] } }))
        .rejects.toThrow("exceeding maxItems (3)");
    });

    it("enforces per-run concurrency without slowing concurrent runs or other paths", async () => {
      const activeByRun = new Map<string, number>();
      const peakByRun = new Map<string, number>();
      const work = tool(
        async ({ run, id }: { run: string; id: number }) => {
          const cur = (activeByRun.get(run) ?? 0) + 1;
          activeByRun.set(run, cur);
          peakByRun.set(run, Math.max(peakByRun.get(run) ?? 0, cur));
          await new Promise((r) => setTimeout(r, 20));
          activeByRun.set(run, (activeByRun.get(run) ?? 1) - 1);
          return id;
        },
        { name: "work", description: "work", schema: z.object({ run: z.string(), id: z.number() }) },
      );
      const graph = compileGraphSpec(
        spec({
          id: "conc",
          name: "Conc",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "n",
              do: { type: "tool", tool: "mcp:t:work", args: { run: "{{input.run}}", id: "{{n}}" } },
              concurrency: 2,
              output: "out",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        {
          checkpointer: new MemorySaver(),
          agentFor: async () => { throw new Error("unused"); },
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: (ref) => (ref === "mcp:t:work" ? work : undefined),
        },
      );
      await Promise.all([
        drain(graph, "run-a", { graphInput: { run: "a", items: [1, 2, 3, 4, 5, 6] } }),
        drain(graph, "run-b", { graphInput: { run: "b", items: [1, 2, 3, 4, 5, 6] } }),
      ]);
      expect(peakByRun.get("a")).toBeLessThanOrEqual(2);
      expect(peakByRun.get("b")).toBeLessThanOrEqual(2);
    });

    it("supports onError fail/collect, retries only failed items on continue, and resets across loop passes", async () => {
      let failOnce = true;
      const calls: string[] = [];
      const flaky = tool(
        async ({ id }: { id: string }) => {
          calls.push(id);
          if (id === "b" && failOnce) {
            failOnce = false;
            throw new Error("boom on b");
          }
          return `ok:${id}`;
        },
        { name: "flaky", description: "flaky", schema: z.object({ id: z.string() }) },
      );
      const deps: GraphRuntimeDeps = {
        checkpointer: new MemorySaver(),
        agentFor: async () => { throw new Error("unused"); },
        modelFor: async () => new EchoModel({}),
        decisionModelFor: async () => { throw new Error("unused"); },
        tool: (ref) => (ref === "mcp:t:flaky" ? flaky : undefined),
      };
      const failGraph = compileGraphSpec(
        spec({
          id: "fail-retry",
          name: "Fail retry",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "id",
              do: { type: "tool", tool: "mcp:t:flaky", args: { id: "{{id}}" } },
              output: "out",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        deps,
      );
      await expect(drain(failGraph, "retry-1", { graphInput: { items: ["a", "b", "c"] } }))
        .rejects.toThrow("boom on b");
      const callsBeforeContinue = [...calls];
      expect(callsBeforeContinue.sort()).toEqual(["a", "b", "c"]);
      calls.length = 0;
      await drain(failGraph, "retry-1", { graphInput: { items: ["a", "b", "c"] }, continueFromCheckpoint: true });
      // Only the failed item ran again.
      expect(calls).toEqual(["b"]);
      expect((await failGraph.getState("retry-1")).values.out).toEqual([
        { item: "a", value: "ok:a" },
        { item: "b", value: "ok:b" },
        { item: "c", value: "ok:c" },
      ]);

      // onError: collect records errors and carries on.
      failOnce = true;
      const collectGraph = compileGraphSpec(
        spec({
          id: "collect",
          name: "Collect",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "id",
              do: { type: "tool", tool: "mcp:t:flaky", args: { id: "{{id}}" } },
              onError: "collect",
              output: "out",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        deps,
      );
      await drain(collectGraph, "collect-1", { graphInput: { items: ["a", "b", "c"] } });
      expect((await collectGraph.getState("collect-1")).values.out).toEqual([
        { item: "a", value: "ok:a" },
        { item: "b", error: "boom on b" },
        { item: "c", value: "ok:c" },
      ]);

      // Foreach inside a loop starts each pass with empty results.
      let batch = 0;
      const nextBatch = tool(
        async () => JSON.stringify(batch++ === 0 ? ["x", "y", "z"] : ["only"]),
        { name: "nextBatch", description: "next", schema: z.object({}) },
      );
      const loopGraph = compileGraphSpec(
        spec({
          id: "loop-foreach",
          name: "Loop foreach",
          nodes: [
            { id: "load", type: "tool", tool: "mcp:t:next", output: "items" },
            {
              id: "each",
              type: "foreach",
              items: "items",
              as: "id",
              do: { type: "transform", set: { upper: "{{id}}" } },
              output: "out",
            },
            {
              id: "more",
              type: "branch",
              cases: [{ when: { path: "items", op: "contains", value: "x" }, to: "load" }],
              default: "end",
            },
          ],
          edges: [
            { from: "start", to: "load" },
            { from: "load", to: "each" },
            { from: "each", to: "more" },
          ],
        }),
        { ...deps, tool: (ref) => (ref === "mcp:t:next" ? nextBatch : undefined) },
      );
      await drain(loopGraph, "loop-fe", { graphInput: {} });
      expect((await loopGraph.getState("loop-fe")).values.out).toEqual([{ item: "only", value: { upper: "only" } }]);
    });
  });

  describe("triage pipeline: foreach + decide + partition + human.choiceLabel + builtin:create_todo + join", () => {
    it("runs the full email triage workflow end to end", async () => {
      const createdTodos: Todo[] = [];
      let nextTodoId = 1;
      const todos: TodoAccess = {
        get: (id) => createdTodos.find((t) => t.id === id),
        list: () => createdTodos,
        create: (input) => {
          const todo: Todo = {
            id: `todo-${nextTodoId++}`,
            title: input.title,
            notes: input.notes ?? "",
            importance: input.importance ?? "normal",
            completed: false,
            steps: (input.steps ?? []).map((s, i) => ({ id: `s${i}`, title: s.title, completed: false })),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            history: [],
            workThreads: [],
            unread: false,
            ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
          };
          createdTodos.push(todo);
          return todo;
        },
        update: () => undefined,
        assign: async () => undefined,
      };
      const builtinTodos = graphTodoTools(todos);
      expect(Object.keys(builtinTodos).sort()).toEqual([
        "builtin:create_todo",
        "builtin:list_todos",
        "builtin:update_todo",
      ]);

      const listUnread = tool(
        async () => JSON.stringify([
          { id: "e1", threadId: "t1", subject: "Prod outage" },
          { id: "e2", threadId: "t2", subject: "Budget review" },
          { id: "e3", threadId: "t3", subject: "Newsletter" },
        ]),
        { name: "mail__list", description: "list", schema: z.object({}) },
      );
      const getThread = tool(
        async ({ id }: { id: string }) => JSON.stringify({ body: `Full thread ${id}` }),
        { name: "mail__get_thread", description: "get", schema: z.object({ id: z.string() }) },
      );
      const scores: Record<string, number> = { "Prod outage": 0.95, "Budget review": 0.55, Newsletter: 0.1 };
      const judgedStates: unknown[] = [];

      const pipeline = spec({
        id: "triage-emails",
        name: "Triage Emails",
        output: "summary",
        nodes: [
          { id: "fetch", type: "tool", tool: "mcp:mail:list", output: "emails" },
          {
            id: "read_threads",
            type: "foreach",
            items: "emails",
            as: "email",
            do: { type: "tool", tool: "mcp:mail:get_thread", args: { id: "{{email.threadId}}" } },
            attach: "thread",
            output: "threads",
          },
          {
            id: "score_each",
            type: "foreach",
            items: "threads",
            as: "email",
            do: {
              type: "decide",
              model: "local:lev",
              questions: { importance: { type: "score", instructions: "How important?", criteria: ["low", "high"] } },
            },
            attach: "triage",
            output: "scored",
          },
          {
            id: "bucket",
            type: "partition",
            items: "scored",
            as: "e",
            buckets: [
              { name: "high", when: { path: "e.triage.importance.score", op: "gte", value: 0.8 } },
              {
                name: "borderline",
                when: [
                  { path: "e.triage.importance.score", op: "gte", value: 0.4 },
                  { path: "e.triage.importance.score", op: "lt", value: 0.8 },
                ],
              },
            ],
            default: "low",
            output: "buckets",
          },
          {
            id: "auto_todos",
            type: "foreach",
            items: "buckets.high",
            as: "email",
            do: {
              type: "tool",
              tool: "builtin:create_todo",
              args: { title: "{{email.subject}}", notes: "{{email.thread.body}}", importance: "high" },
            },
            output: "autoTodos",
          },
          {
            id: "confirm",
            type: "human",
            prompt: "Confirm borderline TODOs",
            choices: "buckets.borderline",
            choiceLabel: "{{subject}} ({{triage.importance.score}})",
            multiple: true,
            output: "confirmed",
          },
          {
            id: "confirmed_todos",
            type: "foreach",
            items: "confirmed.picked",
            as: "email",
            do: {
              type: "tool",
              tool: "builtin:create_todo",
              args: { title: "{{email.subject}}", notes: "{{email.thread.body}}" },
            },
            output: "confirmedTodos",
          },
          { id: "done", type: "join" },
          { id: "summarize", type: "llm", prompt: "Auto={{autoTodos}} Confirmed={{confirmedTodos}}", output: "summary" },
        ],
        edges: [
          { from: "start", to: "fetch" },
          { from: "fetch", to: "read_threads" },
          { from: "read_threads", to: "score_each" },
          { from: "score_each", to: "bucket" },
          { from: "bucket", to: "auto_todos" },
          { from: "bucket", to: "confirm" },
          { from: "auto_todos", to: "done" },
          { from: "confirm", to: "confirmed_todos" },
          { from: "confirmed_todos", to: "done" },
          { from: "done", to: "summarize" },
          { from: "summarize", to: "end" },
        ],
      });

      const graph = compileGraphSpec(pipeline, {
        checkpointer: new MemorySaver(),
        agentFor: async () => { throw new Error("unused"); },
        modelFor: async () => new EchoModel({}),
        decisionModelFor: async () => ({
          model: "lev",
          decide: async (request) => {
            judgedStates.push(request.state);
            const subject = (request.state as { subject?: string }).subject ?? "";
            return {
              model: "lev",
              answers: {
                importance: {
                  type: "score",
                  score: scores[subject] ?? 0,
                  legend: { "0": "low", "1": "high" },
                  probabilities: { "0": 0.1, "1": 0.9 },
                  confidence: 0.9,
                },
              },
            };
          },
        }),
        tool: (ref) =>
          ref === "mcp:mail:list"
            ? listUnread
            : ref === "mcp:mail:get_thread"
              ? getThread
              : builtinTodos[ref as keyof typeof builtinTodos],
      });

      const paused: StreamRunChunk[] = [];
      for await (const ev of graph.streamRun({ graphInput: {} }, { threadId: "triage-run" })) paused.push(ev);
      // Decide inside foreach with omitted `state` judged each item individually, not the full graph state.
      expect(judgedStates).toHaveLength(3);
      expect(judgedStates.every((s) => typeof (s as { subject?: unknown }).subject === "string")).toBe(true);
      // `confirm` is deferred so sibling autonomous `auto_todos` creates urgent TODOs before pausing.
      expect(createdTodos.map((t) => t.title)).toEqual(["Prod outage"]);
      const [ask] = requestedInputs(paused);
      expect(ask?.payload).toEqual({
        type: "graph.human",
        nodeId: "confirm",
        prompt: "Confirm borderline TODOs",
        choices: ["Budget review (0.55)"],
        multiple: true,
      });

      for await (const _ of graph.streamRun(
        { command: { interruptId: ask!.interrupt_id, response: { picked: [0] } } },
        { threadId: "triage-run" },
      )) { /* drain */ }

      expect(createdTodos.map((t) => t.title).sort()).toEqual(["Budget review", "Prod outage"]);
      const finalState = await graph.getState("triage-run");
      expect(finalState.next).toEqual([]);
      expect(finalState.values.summary).toContain("Prod outage");
      expect(finalState.values.summary).toContain("Budget review");
    });

    it("releases concurrency slots on pause, never collects interrupts, and does not slow parallel paths", async () => {
      let sideFinishedAt = 0;
      let foreachFinishedAt = 0;
      const slowTool = tool(
        async ({ v }: { v: string }) => {
          await new Promise((r) => setTimeout(r, 25));
          foreachFinishedAt = performance.now();
          return v;
        },
        { name: "slow", description: "slow", schema: z.object({ v: z.string() }) },
      );
      const fastSide = tool(
        async () => {
          sideFinishedAt = performance.now();
          return "fast";
        },
        { name: "fast", description: "fast", schema: z.object({}) },
      );
      const parallelGraph = compileGraphSpec(
        spec({
          id: "par-conc",
          name: "Parallel Concurrency",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "v",
              do: { type: "tool", tool: "mcp:t:slow", args: { v: "{{v}}" } },
              concurrency: 1,
              output: "out",
            },
            { id: "side", type: "tool", tool: "mcp:t:fast", output: "sideOut" },
            { id: "both", type: "join" },
            { id: "wrap", type: "transform", set: { done: true } },
          ],
          edges: [
            { from: "start", to: "each" },
            { from: "start", to: "side" },
            { from: "each", to: "both" },
            { from: "side", to: "both" },
            { from: "both", to: "wrap" },
            { from: "wrap", to: "end" },
          ],
        }),
        {
          checkpointer: new MemorySaver(),
          agentFor: async () => { throw new Error("unused"); },
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: (ref) => (ref === "mcp:t:slow" ? slowTool : ref === "mcp:t:fast" ? fastSide : undefined),
        },
      );
      for await (const _ of parallelGraph.streamRun({ graphInput: { items: ["a", "b", "c"] } }, { threadId: "par-1" })) {
        /* drain */
      }
      expect(sideFinishedAt).toBeLessThan(foreachFinishedAt);

      // concurrency: 1 + onError: "collect" with two pausing items must release the slot on pause
      // (so both items pause instead of deadlocking) and never collect GraphInterrupt as an error.
      const pauseGraph = compileGraphSpec(
        spec({
          id: "pause-conc",
          name: "Pause Concurrency",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "item",
              do: { type: "agent", prompt: "Ask {{item}}" },
              concurrency: 1,
              onError: "collect",
              output: "answers",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        {
          checkpointer: new MemorySaver(),
          agentFor: async () => ({
            runAsNode: async (prompt) => String(interrupt({ type: "custom.ask", prompt })),
          }),
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: () => undefined,
        },
      );
      for await (const _ of pauseGraph.streamRun({ graphInput: { items: ["one", "two"] } }, { threadId: "pause-c" })) {
        /* drain */
      }
      const pausedState = await pauseGraph.getState("pause-c");
      expect(pausedState.interrupts).toHaveLength(2);
      for (const it of pausedState.interrupts ?? []) {
        for await (const _ of pauseGraph.streamRun(
          { command: { interruptId: it.id, response: `ok:${(it.value as { prompt: string }).prompt}` } },
          { threadId: "pause-c" },
        )) {
          /* drain */
        }
      }
      expect((await pauseGraph.getState("pause-c")).values.answers).toEqual([
        { item: "one", value: "ok:Ask one" },
        { item: "two", value: "ok:Ask two" },
      ]);
    });

    it("handles attach + collect errors, empty-list fan-out, partition edge cases, compound branch, and choiceLabel fallback", async () => {
      const failOnBad = tool(
        async ({ v }: { v: unknown }) => {
          if (v === "bad") throw new Error("bad value");
          return `ok:${String(v)}`;
        },
        { name: "check", description: "check", schema: z.object({ v: z.unknown() }) },
      );
      const deps: GraphRuntimeDeps = {
        checkpointer: new MemorySaver(),
        agentFor: async () => { throw new Error("unused"); },
        modelFor: async () => new EchoModel({}),
        decisionModelFor: async () => { throw new Error("unused"); },
        tool: (ref) => (ref === "mcp:t:check" ? failOnBad : undefined),
      };

      // onError: "collect" + attach on plain object failure and non-object fallback.
      const attachCollect = compileGraphSpec(
        spec({
          id: "attach-collect",
          name: "Attach Collect",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "x",
              do: { type: "tool", tool: "mcp:t:check", args: { v: "{{x.v}}" } },
              attach: "res",
              onError: "collect",
              output: "out",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        deps,
      );
      for await (const _ of attachCollect.streamRun(
        { graphInput: { items: [{ v: "good" }, { v: "bad" }, "primitive"] } },
        { threadId: "ac-1" },
      )) {
        /* drain */
      }
      expect((await attachCollect.getState("ac-1")).values.out).toEqual([
        { v: "good", res: "ok:good" },
        { v: "bad", error: "bad value" },
        { item: "primitive", error: 'Foreach step each uses attach "res", which requires object items.' },
      ]);

      // Empty-list foreach fanning out to two parallel branches into a join.
      const emptyFanout = compileGraphSpec(
        spec({
          id: "empty-fanout",
          name: "Empty Fanout",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "x",
              do: { type: "transform", set: { x: "{{x}}" } },
              output: "out",
            },
            { id: "left", type: "transform", set: { l: 1 } },
            { id: "right", type: "transform", set: { r: 2 } },
            { id: "j", type: "join" },
            { id: "done", type: "transform", set: { sum: "{{l}}+{{r}}" } },
          ],
          edges: [
            { from: "start", to: "each" },
            { from: "each", to: "left" },
            { from: "each", to: "right" },
            { from: "left", to: "j" },
            { from: "right", to: "j" },
            { from: "j", to: "done" },
            { from: "done", to: "end" },
          ],
        }),
        deps,
      );
      for await (const _ of emptyFanout.streamRun({ graphInput: { items: [] } }, { threadId: "ef-1" })) {
        /* drain */
      }
      expect((await emptyFanout.getState("ef-1")).values).toMatchObject({ out: [], l: 1, r: 2, sum: "1+2" });

      // Partition without default (drops unmatched), empty list, non-list failure, compound AND branch, and choiceLabel fallback.
      const partGraph = compileGraphSpec(
        spec({
          id: "part-branch",
          name: "Partition Branch",
          nodes: [
            {
              id: "split",
              type: "partition",
              items: "input.items",
              as: "x",
              buckets: [
                {
                  name: "kept",
                  when: [
                    { path: "x.score", op: "gte", value: 0.5 },
                    { path: "x.score", op: "lt", value: 0.9 },
                  ],
                },
              ],
              output: "buckets",
            },
            {
              id: "route",
              type: "branch",
              cases: [
                {
                  when: [
                    { path: "buckets.kept", op: "exists" },
                    { path: "input.ask", op: "truthy" },
                  ],
                  to: "ask",
                },
              ],
              default: "end",
            },
            {
              id: "ask",
              type: "human",
              prompt: "Pick",
              choices: "input.items",
              choiceLabel: "{{missingField}}",
              output: "picked",
            },
          ],
          edges: [
            { from: "start", to: "split" },
            { from: "split", to: "route" },
            { from: "ask", to: "end" },
          ],
        }),
        deps,
      );
      for await (const _ of partGraph.streamRun(
        { graphInput: { items: [{ title: "Keep", score: 0.7 }, { title: "Drop", score: 0.2 }], ask: false } },
        { threadId: "pb-1" },
      )) {
        /* drain */
      }
      expect((await partGraph.getState("pb-1")).values.buckets).toEqual({ kept: [{ title: "Keep", score: 0.7 }] });

      for await (const _ of partGraph.streamRun({ graphInput: { items: [], ask: false } }, { threadId: "pb-empty" })) {
        /* drain */
      }
      expect((await partGraph.getState("pb-empty")).values.buckets).toEqual({ kept: [] });

      const drainErr = async () => {
        for await (const _ of partGraph.streamRun({ graphInput: { items: "not-a-list" } }, { threadId: "pb-bad" })) {
          /* drain */
        }
      };
      await expect(drainErr()).rejects.toThrow("which is not a list");

      // Compound AND branch routes to human step, and empty choiceLabel falls back to .title / primitive.
      const paused: StreamRunChunk[] = [];
      for await (const ev of partGraph.streamRun(
        { graphInput: { items: [{ title: "Fallback title", score: 0.7 }, "plain string"], ask: true } },
        { threadId: "pb-ask" },
      )) paused.push(ev);
      expect(requestedInputs(paused)[0]?.payload).toMatchObject({
        type: "graph.human",
        choices: ["Fallback title", "plain string"],
      });
    });

    it("holds a downstream join while a start-seeded human step awaits input", async () => {
      let wrapRuns = 0;
      const wrapTool = tool(
        async ({ a, ans }: { a: string; ans: string }) => {
          wrapRuns++;
          return `${a}:${ans}`;
        },
        { name: "wrap", description: "wrap", schema: z.object({ a: z.string(), ans: z.string() }) },
      );
      const graph = compileGraphSpec(
        spec({
          id: "start-human-join",
          name: "Start Human Join",
          nodes: [
            { id: "work", type: "transform", set: { a: "done" } },
            { id: "ask", type: "human", prompt: "Ready?", output: "ans" },
            { id: "both", type: "join" },
            { id: "wrap", type: "tool", tool: "mcp:t:wrap", args: { a: "{{a}}", ans: "{{ans}}" }, output: "summary" },
          ],
          edges: [
            { from: "start", to: "work" },
            { from: "start", to: "ask" },
            { from: "work", to: "both" },
            { from: "ask", to: "both" },
            { from: "both", to: "wrap" },
            { from: "wrap", to: "end" },
          ],
        }),
        {
          checkpointer: new MemorySaver(),
          agentFor: async () => { throw new Error("unused"); },
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: (ref) => (ref === "mcp:t:wrap" ? wrapTool : undefined),
        },
      );

      const paused: StreamRunChunk[] = [];
      for await (const ev of graph.streamRun({ graphInput: {} }, { threadId: "shj-1" })) paused.push(ev);
      expect(wrapRuns).toBe(0);
      expect((await graph.getState("shj-1")).values).toMatchObject({ a: "done" });
      const [ask] = requestedInputs(paused);
      expect(ask).toBeDefined();

      for await (const _ of graph.streamRun(
        { command: { interruptId: ask!.interrupt_id, response: "yes" } },
        { threadId: "shj-1" },
      )) {
        /* drain */
      }
      expect(wrapRuns).toBe(1);
      expect((await graph.getState("shj-1")).values).toMatchObject({ summary: "done:yes" });
    });

    it("cancels mid-foreach without collecting AbortErrors and finishes cleanly on continue", async () => {
      for (const onError of ["fail", "collect"] as const) {
        const controller = new AbortController();
        const completedItems: string[] = [];
        const slowItem = tool(
          async ({ v }: { v: string }, config) => {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 15);
              config?.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                },
                { once: true },
              );
            });
            completedItems.push(v);
            if (completedItems.length === 2 && !controller.signal.aborted) controller.abort();
            return `done:${v}`;
          },
          { name: "slow", description: "slow", schema: z.object({ v: z.string() }) },
        );
        const graph = compileGraphSpec(
          spec({
            id: `cancel-${onError}`,
            name: `Cancel ${onError}`,
            nodes: [
              {
                id: "each",
                type: "foreach",
                items: "input.items",
                as: "v",
                do: { type: "tool", tool: "mcp:t:slow", args: { v: "{{v}}" } },
                concurrency: 2,
                onError,
                output: "results",
              },
            ],
            edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
          }),
          {
            checkpointer: new MemorySaver(),
            agentFor: async () => { throw new Error("unused"); },
            modelFor: async () => new EchoModel({}),
            decisionModelFor: async () => { throw new Error("unused"); },
            tool: (ref) => (ref === "mcp:t:slow" ? slowItem : undefined),
          },
        );
        const items = Array.from({ length: 10 }, (_, i) => `item-${i}`);
        const threadId = `cancel-${onError}-1`;

        await expect(
          (async () => {
            for await (const _ of graph.streamRun(
              { graphInput: { items } },
              { threadId, signal: controller.signal },
            )) {
              /* drain */
            }
          })(),
        ).rejects.toThrow(/Abort/i);

        // Let any deferred abort callbacks settle before inspecting checkpoints.
        await new Promise((r) => setTimeout(r, 25));
        const nonAbortErrors = [];
        for await (const entry of graph.getStateHistory(threadId)) {
          for (const task of entry.tasks ?? []) {
            if (task.error !== undefined && task.error !== null) {
              const name = (task.error as { name?: unknown }).name;
              if (name !== "AbortError") nonAbortErrors.push(task);
            }
          }
        }
        expect(nonAbortErrors).toEqual([]);
        // `onError: "collect"` must never record an AbortError as a collected item failure.
        const midValues = (await graph.getState(threadId)).values;
        const collected = (midValues._foreach_each ?? {}) as Record<number, { error?: unknown }>;
        expect(Object.values(collected).some((v) => v?.error !== undefined)).toBe(false);

        // Continuing from checkpoint finishes all remaining items cleanly without re-running finished ones.
        const ranBeforeContinue = completedItems.length;
        for await (const _ of graph.streamRun({ graphInput: {}, continueFromCheckpoint: true }, { threadId })) {
          /* drain */
        }
        const finalState = await graph.getState(threadId);
        expect(finalState.next).toEqual([]);
        expect(finalState.values.results).toEqual(items.map((v) => ({ item: v, value: `done:${v}` })));
        // At least the first committed item was skipped on continue instead of re-running the whole pass.
        expect(completedItems.filter((v) => v === "item-0")).toHaveLength(1);
        expect(ranBeforeContinue).toBeLessThan(items.length);
      }
    });

    it("does not start queued foreach items after an error in fail mode and recovers on continue", async () => {
      const calls: string[] = [];
      let failFirst = true;
      const stepTool = tool(
        async ({ v }: { v: string }) => {
          calls.push(v);
          if (v === "first" && failFirst) throw new Error("boom");
          return `ok:${v}`;
        },
        { name: "step", description: "step", schema: z.object({ v: z.string() }) },
      );
      const graph = compileGraphSpec(
        spec({
          id: "fail-fast-foreach",
          name: "Fail Fast Foreach",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "v",
              do: { type: "tool", tool: "mcp:t:step", args: { v: "{{v}}" } },
              concurrency: 1,
              onError: "fail",
              output: "results",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        {
          checkpointer: new MemorySaver(),
          agentFor: async () => { throw new Error("unused"); },
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: (ref) => (ref === "mcp:t:step" ? stepTool : undefined),
        },
      );

      await expect(
        (async () => {
          for await (const _ of graph.streamRun(
            { graphInput: { items: ["first", "second", "third"] } },
            { threadId: "ff-1" },
          )) {
            /* drain */
          }
        })(),
      ).rejects.toThrow("boom");
      expect(calls).toEqual(["first"]);

      // Continuing after fixing the failure runs all unfinished items cleanly.
      failFirst = false;
      for await (const _ of graph.streamRun({ graphInput: {}, continueFromCheckpoint: true }, { threadId: "ff-1" })) {
        /* drain */
      }
      expect((await graph.getState("ff-1")).values.results).toEqual([
        { item: "first", value: "ok:first" },
        { item: "second", value: "ok:second" },
        { item: "third", value: "ok:third" },
      ]);
    });

    it("collects a tool-thrown AbortError under onError: collect when the run itself was not aborted", async () => {
      const flakyFetch = tool(
        async ({ v }: { v: string }) => {
          if (v === "timeout") {
            const err = new Error("upstream timeout");
            err.name = "AbortError";
            throw err;
          }
          return `ok:${v}`;
        },
        { name: "fetch", description: "fetch", schema: z.object({ v: z.string() }) },
      );
      const graph = compileGraphSpec(
        spec({
          id: "collect-tool-abort",
          name: "Collect Tool Abort",
          nodes: [
            {
              id: "each",
              type: "foreach",
              items: "input.items",
              as: "v",
              do: { type: "tool", tool: "mcp:t:fetch", args: { v: "{{v}}" } },
              onError: "collect",
              output: "results",
            },
          ],
          edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
        }),
        {
          checkpointer: new MemorySaver(),
          agentFor: async () => { throw new Error("unused"); },
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: (ref) => (ref === "mcp:t:fetch" ? flakyFetch : undefined),
        },
      );

      for await (const _ of graph.streamRun({ graphInput: { items: ["good", "timeout"] } }, { threadId: "cta-1" })) {
        /* drain */
      }
      expect((await graph.getState("cta-1")).values.results).toEqual([
        { item: "good", value: "ok:good" },
        { item: "timeout", error: "upstream timeout" },
      ]);
    });

    it("loads history and resumes pre-upgrade checkpoints written with a non-deferred human node", async () => {
      // Simulate a checkpoint written by the previous compiler layout: non-deferred `ask`
      // (`branch:to:ask` is EphemeralValue) with no `.gate` node and no `_join_*` channels.
      const checkpointer = new MemorySaver();
      const legacyChannels = Annotation.Root({
        input: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        prepared: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        answer: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        final: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
      });
      const legacyCompiled = new StateGraph(legacyChannels)
        .addNode("prep", async () => ({ prepared: "ready" }))
        .addNode("ask", async () => ({
          answer: interrupt({ type: "graph.human", nodeId: "ask", prompt: "Proceed?" }),
        }))
        .addNode("finish", async (state) => ({ final: `${String(state.prepared)}:${String(state.answer)}` }))
        .addEdge(START, "prep")
        .addEdge("prep", "ask")
        .addEdge("ask", "finish")
        .addEdge("finish", END)
        .compile({ checkpointer });

      // 1. Paused run on the old layout.
      await legacyCompiled.invoke({ input: {} }, { configurable: { thread_id: "legacy-paused" } });
      // 2. Answered & finished run on the old layout.
      await legacyCompiled.invoke({ input: {} }, { configurable: { thread_id: "legacy-done" } });
      const legacyDoneState = await legacyCompiled.getState({ configurable: { thread_id: "legacy-done" } });
      const legacyDoneInt = legacyDoneState.tasks.flatMap((t) => t.interrupts)[0]!;
      await legacyCompiled.invoke(
        new Command({ resume: { [legacyDoneInt.id!]: "yes" } }),
        { configurable: { thread_id: "legacy-done" } },
      );

      // Now compile the same spec with the current compiler against the same checkpointer.
      const upgraded = compileGraphSpec(
        spec({
          id: "legacy-human",
          name: "Legacy Human",
          nodes: [
            { id: "prep", type: "transform", set: { prepared: "ready" } },
            { id: "ask", type: "human", prompt: "Proceed?", output: "answer" },
            { id: "finish", type: "transform", set: { final: "{{prepared}}:{{answer}}" } },
          ],
          edges: [
            { from: "start", to: "prep" },
            { from: "prep", to: "ask" },
            { from: "ask", to: "finish" },
            { from: "finish", to: "end" },
          ],
        }),
        {
          checkpointer,
          agentFor: async () => { throw new Error("unused"); },
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: () => undefined,
        },
      );

      // Historical finished run: both state and full history load cleanly.
      const doneState = await upgraded.getState("legacy-done");
      expect(doneState.next).toEqual([]);
      expect(doneState.values.final).toBe("ready:yes");
      const doneHistory = [];
      for await (const h of upgraded.getStateHistory("legacy-done")) doneHistory.push(h);
      expect(doneHistory.length).toBeGreaterThanOrEqual(3);

      // Historical paused run: state, history, and resume all work cleanly.
      const pausedState = await upgraded.getState("legacy-paused");
      expect(pausedState.next).toEqual(["ask"]);
      const pausedHistory = [];
      for await (const h of upgraded.getStateHistory("legacy-paused")) pausedHistory.push(h);
      expect(pausedHistory.length).toBeGreaterThanOrEqual(2);
      const pending = pausedState.tasks?.flatMap((t) => t.interrupts)[0];
      expect(pending).toBeDefined();

      for await (const _ of upgraded.streamRun(
        { command: { interruptId: pending!.id, response: "approved" } },
        { threadId: "legacy-paused" },
      )) {
        /* drain */
      }
      const resumed = await upgraded.getState("legacy-paused");
      expect(resumed.next).toEqual([]);
      expect(resumed.values.final).toBe("ready:approved");
      const resumedHistory = [];
      for await (const h of upgraded.getStateHistory("legacy-paused")) resumedHistory.push(h);
      expect(resumedHistory.length).toBeGreaterThan(pausedHistory.length);

      // Multi-human pre-upgrade run (`start -> h1 -> mid -> h2 -> mid2 -> h3 -> end`):
      // answer h1 on the old layout, pause at h2, upgrade, then finish h2 and h3 without
      // `h3.gate` spinning on a hallucinated pending `h1` arrival.
      const multiCheckpointer = new MemorySaver();
      const multiLegacyChannels = Annotation.Root({
        input: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        a1: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        m1: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        a2: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        m2: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
        a3: Annotation<unknown>({ reducer: (_p, n) => n, default: () => undefined }),
      });
      const multiLegacy = new StateGraph(multiLegacyChannels)
        .addNode("h1", async () => ({ a1: interrupt({ type: "graph.human", nodeId: "h1", prompt: "First?" }) }))
        .addNode("mid", async (state) => ({ m1: `m1:${String(state.a1)}` }))
        .addNode("h2", async () => ({ a2: interrupt({ type: "graph.human", nodeId: "h2", prompt: "Second?" }) }))
        .addNode("mid2", async (state) => ({ m2: `m2:${String(state.a2)}` }))
        .addNode("h3", async () => ({ a3: interrupt({ type: "graph.human", nodeId: "h3", prompt: "Third?" }) }))
        .addEdge(START, "h1")
        .addEdge("h1", "mid")
        .addEdge("mid", "h2")
        .addEdge("h2", "mid2")
        .addEdge("mid2", "h3")
        .addEdge("h3", END)
        .compile({ checkpointer: multiCheckpointer });

      await multiLegacy.invoke({ input: {} }, { configurable: { thread_id: "legacy-multi" } });
      const h1Int = (await multiLegacy.getState({ configurable: { thread_id: "legacy-multi" } })).tasks.flatMap(
        (t) => t.interrupts,
      )[0]!;
      // Answer h1 on the old compiler so the run pauses at h2.
      await multiLegacy.invoke(
        new Command({ resume: { [h1Int.id!]: "one" } }),
        { configurable: { thread_id: "legacy-multi" } },
      );

      const multiUpgraded = compileGraphSpec(
        spec({
          id: "legacy-multi-human",
          name: "Legacy Multi Human",
          nodes: [
            { id: "h1", type: "human", prompt: "First?", output: "a1" },
            { id: "mid", type: "transform", set: { m1: "m1:{{a1}}" } },
            { id: "h2", type: "human", prompt: "Second?", output: "a2" },
            { id: "mid2", type: "transform", set: { m2: "m2:{{a2}}" } },
            { id: "h3", type: "human", prompt: "Third?", output: "a3" },
          ],
          edges: [
            { from: "start", to: "h1" },
            { from: "h1", to: "mid" },
            { from: "mid", to: "h2" },
            { from: "h2", to: "mid2" },
            { from: "mid2", to: "h3" },
            { from: "h3", to: "end" },
          ],
        }),
        {
          checkpointer: multiCheckpointer,
          agentFor: async () => { throw new Error("unused"); },
          modelFor: async () => new EchoModel({}),
          decisionModelFor: async () => { throw new Error("unused"); },
          tool: () => undefined,
        },
      );

      const atH2 = await multiUpgraded.getState("legacy-multi");
      expect(atH2.next).toEqual(["h2"]);
      const h2Int = atH2.tasks?.flatMap((t) => t.interrupts)[0];
      expect(h2Int).toBeDefined();

      // Resuming h2 must reach h3 without spinning at h3.gate.
      for await (const _ of multiUpgraded.streamRun(
        { command: { interruptId: h2Int!.id, response: "two" } },
        { threadId: "legacy-multi" },
      )) {
        /* drain */
      }
      const atH3 = await multiUpgraded.getState("legacy-multi");
      expect(atH3.next).toEqual(["h3"]);
      const h3Int = atH3.tasks?.flatMap((t) => t.interrupts)[0];
      expect(h3Int).toBeDefined();

      for await (const _ of multiUpgraded.streamRun(
        { command: { interruptId: h3Int!.id, response: "three" } },
        { threadId: "legacy-multi" },
      )) {
        /* drain */
      }
      const multiDone = await multiUpgraded.getState("legacy-multi");
      expect(multiDone.next).toEqual([]);
      expect(multiDone.values).toMatchObject({ a1: "one", m1: "m1:one", a2: "two", m2: "m2:two", a3: "three" });
    });
  });
});
