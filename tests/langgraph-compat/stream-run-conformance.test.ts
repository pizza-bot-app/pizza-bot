/** Guards `streamRun()`: stream-mode chunks for chat and graph runs, cancel, HITL, delegation, and the eval bridge. */
import { describe, expect, it } from "vitest";
import { compileGraphSpec, createPizzaBotAgent, type StreamRunChunk } from "@pizza-bot/runtime-langgraph";
import {
  BUILTIN_EVAL_TOOL_REF,
  PIZZA_BOT_AGENT,
  parseGraphSpec,
  type AgentCatalog,
  type InterruptOnPolicy,
  type RunInput,
} from "@pizza-bot/core";
import { MemorySaver } from "@langchain/langgraph";
import { ChatAnthropic } from "@langchain/anthropic";
import { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

class ScriptedModel extends BaseChatModel<Record<string, never>> {
  private i = 0;
  calls = 0;
  readonly boundToolSets: string[][] = [];
  constructor(
    private readonly script: AIMessage[],
    private readonly gate?: { at: number; entered: () => void; release: Promise<void> },
  ) {
    super({});
  }
  _llmType(): string {
    return "scripted-native-spike";
  }
  override bindTools(tools: Array<{ name: string }>): this {
    this.boundToolSets.push(tools.map((item) => item.name));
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

interface ToolEvent {
  event: string;
  toolCallId?: string;
  name?: string;
  input?: unknown;
  output?: { content?: unknown };
}

const toolEvents = (chunks: StreamRunChunk[]) =>
  chunks.filter((c) => c.mode === "tools").map((c) => ({ namespace: c.namespace, ...(c.data as ToolEvent) }));

const toolOutput = (chunks: StreamRunChunk[], toolCallId: string, name: string) =>
  toolEvents(chunks)
    .filter((e) => e.event === "on_tool_end" && e.toolCallId === toolCallId && e.name === name)
    .map((e) => String(e.output?.content ?? ""))
    .join("");

const rootFiles = (chunks: StreamRunChunk[]) =>
  (chunks.filter((c) => c.namespace.length === 0 && c.mode === "values").at(-1)?.data as
    { files?: Record<string, unknown> } | undefined)?.files ?? {};

function agentCatalog(
  id: string,
  description: string,
  systemPrompt: string,
  declaredTools: string[],
  interruptOn: InterruptOnPolicy = {},
): AgentCatalog {
  return new Map([[
    id,
    { id, name: id, description, systemPrompt, source: "user", declaredTools, skills: [], interruptOn },
  ]]);
}

const delegate = (id: string, description = "run the check") =>
  new AIMessage({
    content: "",
    tool_calls: [{ id, name: "task", args: { description, subagent_type: "specialist" }, type: "tool_call" }],
  });

const callTool = (id: string, name: string, args: Record<string, unknown> = {}) =>
  new AIMessage({ content: "", tool_calls: [{ id, name, args, type: "tool_call" }] });

async function runOnce(model: ScriptedModel, deps: Omit<Parameters<typeof createPizzaBotAgent>[1], "model"> = {}) {
  const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
    model,
    checkpointer: new MemorySaver(),
    ...deps,
  });
  return collect(agent.streamRun(say("go"), { threadId: newThread("tools") }));
}

const externalReadFile = () =>
  tool(() => "external file", {
    name: "filesystem-mcp-server__read_file",
    description: "read an external file",
    schema: z.object({}),
  });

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

  it("streams a graph run's node tasks, defers a parallel human step until the agent finishes, and pauses on each", async () => {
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

    // `ask` is deferred so sibling autonomous work runs (and pauses) first.
    const nodeTasks = paused.filter((c) => c.namespace.length === 0 && c.mode === "tasks").map((c) => (c.data as { name: string }).name);
    expect(new Set(nodeTasks)).toEqual(new Set(["assistant"]));
    expect(paused.some((c) => c.namespace[0]?.startsWith("assistant:") && c.namespace.some((s) => s.startsWith("tools:")))).toBe(true);
    const firstPauses = rootInterrupts(paused);
    expect(firstPauses.map((i) => ((i.value as { type?: string }).type === "graph.human" ? "human" : "approval"))).toEqual(["approval"]);

    const approval = firstPauses[0]!;
    const resumed = await collect(graph.streamRun(approve(approval.id), { threadId }));
    const resumedTasks = resumed.filter((c) => c.namespace.length === 0 && c.mode === "tasks").map((c) => (c.data as { name: string }).name);
    expect(resumedTasks).toContain("ask");
    expect(rootInterrupts(resumed).map((i) => ((i.value as { type?: string }).type === "graph.human" ? "human" : "approval"))).toEqual(["human"]);
    const state = await graph.getState(threadId);
    expect(state.values).toMatchObject({ reply: "Delegation completed." });
    expect(state.next).toEqual(["ask"]);
  });
});

describe("streamRun tool surface", () => {
  it("does not expose the opt-in write_todos tool", async () => {
    const model = new ScriptedModel([new AIMessage({ content: "Done." })]);
    await runOnce(model);
    expect(model.boundToolSets.flat()).not.toContain("write_todos");
  });

  it("streams write_file on the tools mode and lands it in values.files", async () => {
    const chunks = await runOnce(
      new ScriptedModel([
        callTool("wf1", "write_file", { file_path: "/artifact.txt", content: "hello" }),
        new AIMessage({ content: "Done." }),
      ]),
    );
    expect(toolEvents(chunks).some((e) => e.event === "on_tool_start" && e.name === "write_file")).toBe(true);
    expect(rootFiles(chunks)).toHaveProperty(["/artifact.txt"]);
  });

  it("lets a subagent handle its own tool error before completing the delegated task", async () => {
    const boomTool = tool(
      () => {
        throw new Error("kaboom inside subagent");
      },
      { name: "boom", description: "always throws", schema: z.object({}) },
    );
    const chunks = await runOnce(
      new ScriptedModel([
        delegate("task-1"),
        callTool("boom-1", "boom"),
        new AIMessage({ content: "Subagent recovered." }),
        new AIMessage({ content: "Delegation completed." }),
      ]),
      {
        tools: { "mcp:test:boom": boomTool },
        catalog: { test: ["boom"] },
        agents: agentCatalog("specialist", "Handles delegated checks.", "Complete the delegated check.", ["mcp:test:boom"]),
      },
    );
    expect(toolEvents(chunks).some((e) => e.toolCallId === "boom-1" && e.namespace.length > 0)).toBe(true);
    expect(JSON.stringify(chunks.filter((c) => c.namespace.length > 0 && c.mode === "values").at(-1)?.data))
      .toContain("kaboom inside subagent");
    expect(lastRootValues(chunks)?.messages?.at(-1)?.content).toBe("Delegation completed.");
  });

  it("hands a subagent an MCP tool whose original name is reserved", async () => {
    const model = new ScriptedModel([
      delegate("task-reserved-1"),
      new AIMessage({ content: "Subagent completed." }),
      new AIMessage({ content: "Delegation completed." }),
    ]);
    const chunks = await runOnce(model, {
      tools: { "mcp:filesystem-mcp-server:read_file": externalReadFile() },
      catalog: { "filesystem-mcp-server": ["read_file"] },
      agents: agentCatalog("specialist", "Handles delegated checks.", "Complete the delegated check.", [
        "mcp:filesystem-mcp-server:read_file",
      ]),
    });
    expect(model.boundToolSets.some((tools) =>
      tools.includes("filesystem-mcp-server__read_file") && tools.includes("read_file")
    )).toBe(true);
    expect(lastRootValues(chunks)?.messages?.at(-1)?.content).toBe("Delegation completed.");
  });

  it("bridges only the builtin filesystem tools into the eval sandbox, never a bound MCP tool", async () => {
    // `ptc` names tools by string, and an MCP server whose own tool is also called
    // read_file binds as filesystem-mcp-server__read_file. If upstream ever resolved
    // those names loosely, generated code could reach an MCP tool and bypass the HITL
    // approval an agent declares through `interruptOn`.
    const model = new ScriptedModel([
      delegate("task-bridge-1", "list the bridge"),
      callTool("eval-bridge-1", "eval", { code: "Object.keys(tools).sort().join(',')" }),
      new AIMessage({ content: "Listed the bridge." }),
      new AIMessage({ content: "Delegation completed." }),
    ]);
    const chunks = await runOnce(model, {
      tools: { "mcp:filesystem-mcp-server:read_file": externalReadFile() },
      catalog: { "filesystem-mcp-server": ["read_file"] },
      agents: agentCatalog("specialist", "Handles delegated checks.", "Complete the delegated check.", [
        BUILTIN_EVAL_TOOL_REF,
        "mcp:filesystem-mcp-server:read_file",
      ]),
    });
    // The worker really was handed both colliding names, so the filter had a choice.
    expect(model.boundToolSets.some((tools) =>
      tools.includes("filesystem-mcp-server__read_file") && tools.includes("read_file")
    )).toBe(true);
    // The exact sorted set, so an extra reachable tool fails too.
    expect(toolOutput(chunks, "eval-bridge-1", "eval")).toBe("→ editFile,glob,grep,ls,readFile,writeFile");
  });

  it("lands a bridged write from inside the sandbox in values.files", async () => {
    // The guest runs on a worker thread, so its tool calls are satisfied back on
    // this one, outside the eval call's async context. If that hop ever lost the
    // run config, the write would succeed in the sandbox and vanish from state.
    const chunks = await runOnce(
      new ScriptedModel([
        callTool("eval-write-1", "eval", {
          code: "await tools.writeFile({ file_path: '/guest.txt', content: 'from the guest' })",
        }),
        new AIMessage({ content: "Wrote it." }),
      ]),
    );
    expect(rootFiles(chunks)).toHaveProperty(["/guest.txt"]);
  });

  it("finishes parallel evals in one turn and lands both bridged writes", async () => {
    const write = (id: string, path: string) => ({
      id,
      name: "eval",
      args: { code: `await tools.writeFile({ file_path: '${path}', content: '${id}' })` },
      type: "tool_call" as const,
    });
    const chunks = await runOnce(
      new ScriptedModel([
        new AIMessage({ content: "", tool_calls: [write("eval-par-1", "/first.txt"), write("eval-par-2", "/second.txt")] }),
        new AIMessage({ content: "Wrote both." }),
      ]),
    );
    expect(Object.keys(rootFiles(chunks))).toEqual(expect.arrayContaining(["/first.txt", "/second.txt"]));
  });

  it("gives each task() dispatched from one eval its own tool call id", async () => {
    // The web keys delegations on the task call's id, so siblings sharing the eval
    // call's id would collapse into one Activity card.
    const chunks = await runOnce(
      new ScriptedModel([
        callTool("eval-dispatch-1", "eval", {
          code: `(await Promise.all(["fact a", "fact b"].map((d) => task({ description: d, subagentType: "specialist" })))).join(" | ")`,
        }),
        new AIMessage({ content: "done" }),
      ]),
      { agents: agentCatalog("specialist", "Answers facts.", "Answer the fact.", []) },
    );
    const taskStarts = toolEvents(chunks).filter((e) => e.event === "on_tool_start" && e.name === "task");
    const ids = taskStarts.map((e) => e.toolCallId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain("eval-dispatch-1");
    expect(taskStarts.map((e) => JSON.stringify(e.input)).sort()).toEqual([
      expect.stringContaining("fact a"),
      expect.stringContaining("fact b"),
    ]);
  });

  it("refuses task() from eval for a subagent whose tools need approval", async () => {
    // A pause inside the bridge can't suspend guest code: the run would finish and
    // leave behind an approval that resumes nothing.
    let sends = 0;
    const gatedSend = tool(() => {
      sends++;
      return "sent";
    }, { name: "mailer__send", description: "send mail", schema: z.object({}) });
    const chunks = await runOnce(
      new ScriptedModel([
        callTool("eval-gated-1", "eval", {
          code: `try { await task({ description: "send the mail", subagentType: "specialist" }) } catch (e) { console.log("refused: " + e.message) }`,
        }),
        callTool("send-1", "mailer__send"),
        new AIMessage({ content: "Done." }),
      ]),
      { tools: { "mcp:mailer:send": gatedSend }, catalog: { mailer: ["send"] }, agents: mailerAgents },
    );
    expect(toolOutput(chunks, "eval-gated-1", "eval")).toContain('refused: subagent "specialist" asks for approval');
    expect(rootInterrupts(chunks)).toEqual([]);
    expect(toolEvents(chunks).some((e) => e.name === "task")).toBe(false);
    expect(sends).toBe(0);
  });

  it("dispatches a subagent from eval without offering it ask_user", async () => {
    const model = new ScriptedModel([
      callTool("eval-ask-1", "eval", {
        code: `await task({ description: "answer", subagentType: "specialist" })`,
      }),
      new AIMessage({ content: "fact" }),
      new AIMessage({ content: "Done." }),
    ]);
    const chunks = await runOnce(model, {
      agents: agentCatalog("specialist", "Answers facts.", "Answer the fact.", []),
    });
    expect(toolOutput(chunks, "eval-ask-1", "eval")).toContain("fact");
    expect(rootInterrupts(chunks)).toEqual([]);
    // Binding order: root turn, the eval-dispatched subagent, root's final turn.
    expect(model.boundToolSets[0]).toContain("ask_user");
    expect(model.boundToolSets[1]).not.toContain("ask_user");
  });
});

describe("streamRun ask_user", () => {
  const respond = (interruptId: string, message: string): RunInput => ({
    command: { interruptId, decisions: [{ decision: "respond", message }] },
  });
  const askUser = (id: string, question: string) => callTool(id, "ask_user", { question });
  const actionRequests = (interrupt: { value: unknown } | undefined) =>
    (interrupt?.value as { actionRequests?: Array<{ name: string; args: unknown }> } | undefined)?.actionRequests;

  it("pauses the orchestrator for a free-text answer that returns as the tool result", async () => {
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([askUser("ask-1", "Window or aisle?"), new AIMessage({ content: "Booked aisle." })]),
      checkpointer: new MemorySaver(),
    });
    const threadId = newThread("ask_root");
    const paused = await collect(agent.streamRun(say("book a seat"), { threadId }));
    const [interrupt] = rootInterrupts(paused);
    expect(actionRequests(interrupt)).toEqual([{ name: "ask_user", args: { question: "Window or aisle?" }, description: expect.any(String) }]);
    expect((interrupt!.value as { reviewConfigs?: unknown }).reviewConfigs).toEqual([
      { actionName: "ask_user", allowedDecisions: ["respond"] },
    ]);
    expect((await agent.getState(threadId)).awaitingInput).toBe(true);

    const resumed = await collect(agent.streamRun(respond(interrupt!.id, "Aisle"), { threadId }));
    expect(toolOutput(resumed, "ask-1", "ask_user")).toBe("");
    const messages = lastRootValues(resumed)?.messages as Array<{ content: unknown; tool_call_id?: string; status?: string }>;
    expect(messages.find((m) => m.tool_call_id === "ask-1")).toMatchObject({ content: "Aisle", status: "success" });
    expect(messages.at(-1)?.content).toBe("Booked aisle.");
  });

  describe("with choices", () => {
    type Answer = Extract<Extract<RunInput, { command: unknown }>["command"], { decisions: unknown }>["decisions"][number];
    const start = async (name: string, args: Record<string, unknown>, ...rest: AIMessage[]) => {
      const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
        model: new ScriptedModel([callTool("ask-c", "ask_user", args), ...rest, new AIMessage({ content: "Noted." })]),
        checkpointer: new MemorySaver(),
      });
      const threadId = newThread(name);
      const chunks = await collect(agent.streamRun(say("plan it"), { threadId }));
      const [interrupt] = rootInterrupts(chunks);
      const answer = (decision: Omit<Answer, "decision">) =>
        collect(agent.streamRun({
          command: { interruptId: interrupt!.id, decisions: [{ decision: "respond", ...decision }] },
        }, { threadId }));
      return { agent, threadId, chunks, interrupt, answer };
    };
    const result = (chunks: Parameters<typeof lastRootValues>[0], id = "ask-c") =>
      (lastRootValues(chunks)?.messages as Array<{ content: unknown; tool_call_id?: string; status?: string }>)
        .find((message) => message.tool_call_id === id);
    const seat = { question: "Which seat?", choices: ["Aisle", "Window"] };
    const days = { question: "Which days?", choices: ["Mon", "Tue", "Wed"], multiple: true };

    it("returns the picked choice, or a typed answer that was never offered", async () => {
      const picked = await start("choice_one", seat);
      expect(actionRequests(picked.interrupt)).toMatchObject([{ name: "ask_user", args: seat }]);
      expect(result(await picked.answer({ picked: ["Window"] }))).toMatchObject({ content: "Window", status: "success" });
      const typed = await start("choice_other", seat);
      expect(result(await typed.answer({ message: "Exit row" }))?.content).toBe("Exit row");
    });

    it("returns several choices in the offered order with the typed answer beside them", async () => {
      const { answer } = await start("choice_many", days);
      expect(result(await answer({ picked: ["Wed", "Mon"], message: "Fri" }))?.content).toBe("Mon\nWed\nOther: Fri");
    });

    it.each<[string, Record<string, unknown>, Omit<Answer, "decision">, string]>([
      ["a choice that was not offered", seat, { picked: ["Cockpit"] }, "was not offered"],
      ["two answers to a single choice", seat, { picked: ["Aisle", "Window"] }, "one choice or a typed answer"],
      ["a choice and a typed answer to a single choice", seat, { picked: ["Aisle"], message: "x" }, "one choice or a typed answer"],
      ["a repeated choice", days, { picked: ["Mon", "Mon"] }, "repeats a choice"],
      ["an empty answer", days, { picked: [], message: " " }, "it is empty"],
      ["a pick that is not a list", days, { picked: "Mon" as never }, "must be a list"],
      ["a pick for a question without choices", { question: "Why?" }, { picked: ["Mon"] }, "no choices"],
    ])("refuses %s and keeps the question pending", async (_case, args, decision, problem) => {
      const { agent, threadId, interrupt, answer } = await start("choice_bad", args);
      await expect(answer(decision)).rejects.toThrow(problem);
      const state = await agent.getState(threadId);
      expect(state.awaitingInput).toBe(true);
      expect(state.interrupts?.[0]?.id).toBe(interrupt!.id);
    });

    it.each([
      ["too many", Array.from({ length: 11 }, (_, i) => `Option ${i}`)],
      ["overlong", ["x".repeat(201)]],
      ["repeated", ["Same", "Same "]],
    ])("sends %s choices back to the model instead of the user", async (_case, choices) => {
      const { chunks, interrupt, agent, threadId } = await start("choice_schema", { question: "Which?", choices });
      expect(interrupt).toBeUndefined();
      expect((await agent.getState(threadId)).awaitingInput).toBe(false);
      expect(result(chunks)?.status).toBe("error");
    });
  });

  it("pauses parallel questions as one batch that resumes with an answer each", async () => {
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([
        new AIMessage({
          content: "",
          tool_calls: [
            { id: "ask-a", name: "ask_user", args: { question: "Which city?" }, type: "tool_call" },
            { id: "ask-b", name: "ask_user", args: { question: "How many nights?" }, type: "tool_call" },
          ],
        }),
        new AIMessage({ content: "Two nights in Lisbon." }),
      ]),
      checkpointer: new MemorySaver(),
    });
    const threadId = newThread("ask_batch");
    const [interrupt] = rootInterrupts(await collect(agent.streamRun(say("book a hotel"), { threadId })));
    expect(actionRequests(interrupt)?.map((request) => request.name)).toEqual(["ask_user", "ask_user"]);

    const resumed = await collect(agent.streamRun({
      command: {
        interruptId: interrupt!.id,
        decisions: [{ decision: "respond", message: "Lisbon" }, { decision: "respond", message: "Two" }],
      },
    }, { threadId }));
    const messages = lastRootValues(resumed)?.messages as Array<{ content: unknown; tool_call_id?: string }>;
    expect(messages.find((m) => m.tool_call_id === "ask-a")?.content).toBe("Lisbon");
    expect(messages.find((m) => m.tool_call_id === "ask-b")?.content).toBe("Two");
    expect(messages.at(-1)?.content).toBe("Two nights in Lisbon.");
  });

  it("batches a question with a gated call, resuming each with its own decision", async () => {
    let sends = 0;
    const send = tool(() => {
      sends++;
      return "sent";
    }, { name: "mailer__send", description: "send", schema: z.object({}) });
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel([
        delegate("task-mixed", "send it"),
        new AIMessage({
          content: "",
          tool_calls: [
            { id: "ask-m", name: "ask_user", args: { question: "Add a signature?" }, type: "tool_call" },
            { id: "send-m", name: "mailer__send", args: {}, type: "tool_call" },
          ],
        }),
        new AIMessage({ content: "Sent with a signature." }),
        new AIMessage({ content: "Done." }),
      ]),
      tools: { "mcp:mailer:send": send },
      catalog: { mailer: ["send"] },
      agents: mailerAgents,
      checkpointer: new MemorySaver(),
    });
    const threadId = newThread("ask_mixed");
    const [interrupt] = rootInterrupts(await collect(agent.streamRun(say("send it"), { threadId })));
    expect(interrupt?.value).toMatchObject({
      actionRequests: [{ name: "ask_user" }, { name: "mailer__send" }],
      reviewConfigs: expect.arrayContaining([
        { actionName: "ask_user", allowedDecisions: ["respond"] },
        { actionName: "mailer__send", allowedDecisions: ["approve", "reject"] },
      ]),
    });

    const resumed = await collect(agent.streamRun({
      command: { interruptId: interrupt!.id, decisions: [{ decision: "respond", message: "Yes" }, { decision: "approve" }] },
    }, { threadId }));
    expect(sends).toBe(1);
    const messages = lastRootValues(resumed)?.messages as Array<{ content: unknown; tool_call_id?: string }>;
    expect(messages.find((m) => m.tool_call_id === "task-mixed")?.content).toBe("Sent with a signature.");
    expect(messages.at(-1)?.content).toBe("Done.");
  });

  it("resumes a subagent's question in place, keeping the work it did before asking", async () => {
    let lookups = 0;
    const lookup = tool(() => {
      lookups++;
      return "three flights";
    }, { name: "travel__search", description: "search flights", schema: z.object({}) });
    const model = new ScriptedModel([
      delegate("task-ask", "book a flight"),
      callTool("search-1", "travel__search"),
      callTool("ask-sub-1", "ask_user", { question: "Morning or evening?", choices: ["Morning", "Evening"] }),
      new AIMessage({ content: "Booked the evening flight." }),
      new AIMessage({ content: "Your evening flight is booked." }),
    ]);
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model,
      tools: { "mcp:travel:search": lookup },
      catalog: { travel: ["search"] },
      agents: agentCatalog("specialist", "Books travel.", "Book it.", ["mcp:travel:search"]),
      checkpointer: new MemorySaver(),
    });
    const threadId = newThread("ask_sub");
    const paused = await collect(agent.streamRun(say("book me a flight"), { threadId }));
    const interrupts = rootInterrupts(paused);
    expect(interrupts).toHaveLength(1);
    expect(actionRequests(interrupts[0])?.[0]).toMatchObject({ name: "ask_user", args: { question: "Morning or evening?" } });
    expect(paused.some((c) => c.mode === "tools" && (c.data as { event?: string }).event === "on_tool_error")).toBe(false);

    const resumed = await collect(agent.streamRun({
      command: { interruptId: interrupts[0]!.id, decisions: [{ decision: "respond", picked: ["Evening"] }] },
    }, { threadId }));
    const subagentMessages = resumed
      .filter((c) => c.mode === "values" && c.namespace.length > 0)
      .flatMap((c) => (c.data as { messages?: Array<{ content: unknown; tool_call_id?: string }> }).messages ?? []);
    expect(subagentMessages.find((m) => m.tool_call_id === "ask-sub-1")?.content).toBe("Evening");
    expect(lookups).toBe(1);
    const messages = lastRootValues(resumed)?.messages as Array<{ content: unknown; tool_call_id?: string }>;
    expect(messages.find((m) => m.tool_call_id === "task-ask")?.content).toBe("Booked the evening flight.");
    expect(messages.at(-1)?.content).toBe("Your evening flight is booked.");
  });
});

describe("streamRun replay after the output limit", () => {
  const anthropicStream = (events: Array<Record<string, unknown> & { type: string }>) =>
    new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  const messageStart = {
    type: "message_start",
    message: { id: "msg", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } },
  };

  it("replays only the completed call of a turn cut off mid-call, each with its result", async () => {
    // The runtime keeps the provider's tool_use blocks in content, and Anthropic
    // rejects a replayed tool_use that no tool_result answers.
    const mixedTurn = [
      messageStart,
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Writing it now." } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_a", name: "ls", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"/"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_b", name: "write_file", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"file_path":"/r.md","content":"unfin' } },
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ];
    const doneTurn = [
      messageStart,
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const fetchFn = (async (_input: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      return anthropicStream(requests.length === 1 ? mixedTurn : doneTurn);
    }) as typeof fetch;
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ChatAnthropic({ model: "claude-test", apiKey: "test", clientOptions: { fetch: fetchFn } }),
      checkpointer: new MemorySaver(),
    });

    await collect(agent.streamRun(say("go"), { threadId: newThread("anthropic-replay") }));

    expect(requests).toHaveLength(2);
    const blocks = requests[1]!.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as Array<{
      type: string;
      id?: string;
      tool_use_id?: string;
    }>;
    const calls = blocks.filter((b) => b.type === "tool_use").map((b) => b.id);
    const results = blocks.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
    expect(calls).toEqual(["toolu_a"]);
    expect(results).toEqual(["toolu_a"]);
  });
});
