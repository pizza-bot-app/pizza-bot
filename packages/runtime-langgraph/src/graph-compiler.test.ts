import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { RunnableLambda } from "@langchain/core/runnables";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { parseGraphSpec, type DecisionRequest, type GraphSpec, type RunInput } from "@pizza-bot/core";
import { compileGraphSpec, type GraphRuntimeDeps } from "./graph-compiler.js";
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
});
