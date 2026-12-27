import { describe, expect, it } from "vitest";
import { foldDelegationChunk, projectDelegations, type SubagentLike, type TaskDelegations } from "./delegations.js";

const start = (taskId: string, callId: string, args: Record<string, unknown> = {}) => ({
  id: taskId,
  name: "tools",
  input: { lg_tool_call: { id: callId, name: "task", args: { subagent_type: "researcher", description: "dig", ...args } } },
  triggers: ["__pregel_push"],
});
const result = (taskId: string, extra: Record<string, unknown> = {}) => ({
  id: taskId,
  name: "tools",
  result: [],
  error: null,
  interrupts: [],
  ...extra,
});

function fold(chunks: Array<[string[], unknown, number]>): TaskDelegations {
  return chunks.reduce<TaskDelegations>((acc, [ns, chunk, at]) => foldDelegationChunk(acc, ns, chunk, at), new Map());
}

const none = { subagents: [], messages: [], interrupted: false };

describe("foldDelegationChunk", () => {
  it("binds a task call to its subagent's namespace from the tools Send", () => {
    const tasks = fold([[[], start("pt-1", "call-1"), 10]]);
    expect(tasks.get("call-1")).toMatchObject({
      taskId: "pt-1",
      namespace: ["tools:pt-1"],
      subagent: "researcher",
      title: "dig",
      parentId: null,
      depth: 1,
      startedAt: 10,
      paused: false,
    });
  });

  it("nests a delegation started inside a subagent under its parent", () => {
    const tasks = fold([
      [[], start("pt-1", "call-1"), 10],
      [["tools:pt-1"], start("pt-2", "call-2", { subagent_type: "writer" }), 20],
    ]);
    expect(tasks.get("call-2")).toMatchObject({
      namespace: ["tools:pt-1", "tools:pt-2"],
      parentId: "call-1",
      depth: 2,
    });
  });

  it("ignores other tools and other nodes", () => {
    const empty: TaskDelegations = new Map();
    const other = { ...start("pt-1", "call-1"), input: { lg_tool_call: { id: "c", name: "search", args: {} } } };
    expect(foldDelegationChunk(empty, [], other, 0)).toBe(empty);
    expect(foldDelegationChunk(empty, [], { id: "x", name: "model_request", input: {} }, 0)).toBe(empty);
  });

  it("completes, fails or pauses a delegation from its task's result", () => {
    const base = fold([[[], start("pt-1", "call-1"), 10]]);
    expect(foldDelegationChunk(base, [], result("pt-1"), 30).get("call-1")).toMatchObject({ completedAt: 30, paused: false });
    expect(foldDelegationChunk(base, [], result("pt-1", { error: "boom" }), 30).get("call-1")).toMatchObject({ error: "boom" });
    const paused = foldDelegationChunk(base, [], result("pt-1", { interrupts: [{ id: "i1", value: {} }] }), 30).get("call-1");
    expect(paused).toMatchObject({ paused: true });
    expect(paused?.completedAt).toBeUndefined();
  });

  it("reads a bubbled-up GraphInterrupt error as a pause, not a failure", () => {
    const base = fold([[[], start("pt-1", "call-1"), 10]]);
    const bubbled = result("pt-1", { error: { message: JSON.stringify([{ id: "i1", value: { actionRequests: [] } }]) } });
    const d = foldDelegationChunk(base, [], bubbled, 30).get("call-1");
    expect(d).toMatchObject({ paused: true });
    expect(d?.error).toBeUndefined();
  });

  it("keeps the first start time when a resumed task starts again", () => {
    const tasks = fold([
      [[], start("pt-1", "call-1"), 10],
      [[], result("pt-1", { interrupts: [{ id: "i1", value: {} }] }), 20],
      [[], start("pt-1", "call-1"), 50],
    ]);
    expect(tasks.get("call-1")).toMatchObject({ startedAt: 10, paused: false });
  });
});

describe("projectDelegations", () => {
  const subagent = (over: Partial<SubagentLike> = {}): SubagentLike => ({
    id: "call-1",
    toolCall: { args: { subagent_type: "researcher", description: "dig" } },
    status: "running",
    result: null,
    namespace: [],
    parentId: null,
    depth: 1,
    ...over,
  });

  it("reconstructs a checkpointed delegation with no timing", () => {
    const out = projectDelegations({ ...none, subagents: [subagent({ status: "complete", result: "found it" })], tasks: new Map() });
    expect(out["call-1"]).toEqual({
      delegationId: "call-1",
      subagent: "researcher",
      title: "dig",
      status: "completed",
      output: "found it",
      parentId: null,
      depth: 1,
    });
  });

  it("times and nests streamed delegations, including ones the SDK does not track", () => {
    const tasks = fold([
      [[], start("pt-1", "call-1"), 10],
      [["tools:pt-1"], start("pt-2", "call-2", { subagent_type: "writer", description: "draft" }), 20],
      [["tools:pt-1"], result("pt-2"), 40],
    ]);
    const out = projectDelegations({ ...none, subagents: [subagent()], tasks });
    expect(out["call-1"]).toMatchObject({ status: "running", startedAt: 10, depth: 1 });
    expect(out["call-2"]).toMatchObject({
      subagent: "writer",
      status: "completed",
      startedAt: 20,
      completedAt: 40,
      parentId: "call-1",
      depth: 2,
    });
  });

  it("marks unfinished delegations awaiting input while the thread is paused", () => {
    const out = projectDelegations({
      ...none,
      interrupted: true,
      subagents: [subagent(), subagent({ id: "call-2", status: "complete" })],
      tasks: new Map(),
    });
    expect(out["call-1"]!.status).toBe("awaiting-input");
    expect(out["call-2"]!.status).toBe("completed");
  });

  it("fails a delegation whose task tool message errored, and groups calls by their AI message", () => {
    const messages = [
      { id: "ai-1", type: "ai", tool_calls: [{ id: "call-1", name: "task", args: {} }, { id: "call-2", name: "task", args: {} }] },
      { type: "tool", tool_call_id: "call-1", status: "error", content: "search rejected its arguments" },
    ];
    const out = projectDelegations({
      ...none,
      messages,
      subagents: [subagent({ status: "complete" }), subagent({ id: "call-2" })],
      tasks: new Map(),
    });
    expect(out["call-1"]).toMatchObject({ status: "error", errorText: "search rejected its arguments", batchId: "ai-1" });
    expect(out["call-2"]).toMatchObject({ batchId: "ai-1" });
  });
});
