import { describe, expect, it } from "vitest";
import { parseGraphSpec, type GraphSpec } from "@pizza-bot/core";
import {
  agentNodeNamespace,
  foldGraphRun,
  graphEdges,
  graphLayout,
  graphRequests,
  isHumanRequest,
  taskFrameFromChunk,
  taskFramesFromHistory,
  traversedEdges,
  type TaskFrame,
} from "./graph-run.js";

function spec(): GraphSpec {
  const parsed = parseGraphSpec({
    id: "triage",
    name: "Triage",
    nodes: [
      { id: "prepare", type: "transform", set: { ticket: "{{input.body.ticket}}" } },
      {
        id: "route",
        type: "branch",
        cases: [{ when: { path: "ticket", op: "contains", value: "urgent" }, to: "approve" }],
        default: "draft",
      },
      { id: "approve", type: "human", label: "Approve", prompt: "Owner?", output: "owner" },
      { id: "draft", type: "agent", prompt: "Reply to {{ticket}}", output: "reply" },
    ],
    edges: [
      { from: "start", to: "prepare" },
      { from: "prepare", to: "route" },
      { from: "approve", to: "draft" },
      { from: "draft", to: "end" },
    ],
  });
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.spec;
}

const tasksEvent = (data: Record<string, unknown>, namespace: string[] = []) => [data, namespace] as const;

const human = { type: "graph.human", nodeId: "approve", prompt: "Owner?" };

describe("taskFrameFromChunk", () => {
  it("reads start and result frames at the root namespace", () => {
    expect(
      taskFrameFromChunk(
        ...tasksEvent({ id: "t1", name: "prepare", input: { input: {} }, triggers: ["branch:to:prepare"], interrupts: [] }),
      ),
    ).toEqual({ kind: "start", id: "t1", name: "prepare", input: { input: {} } });
    expect(
      taskFrameFromChunk(...tasksEvent({ id: "t1", name: "prepare", result: { ticket: "x" }, interrupts: [], error: null })),
    ).toEqual({ kind: "result", id: "t1", name: "prepare", result: { ticket: "x" }, interrupts: [] });
  });

  it("ignores an agent node's inner tasks and other channels", () => {
    expect(taskFrameFromChunk(...tasksEvent({ id: "t2", name: "model_request", input: {} }, ["draft:abc"]))).toBeUndefined();
    expect(taskFrameFromChunk({ messages: [] })).toBeUndefined();
  });

  it("keeps a pause's interrupts and an error's text", () => {
    expect(
      taskFrameFromChunk(
        ...tasksEvent({ id: "t3", name: "approve", result: {}, interrupts: [{ id: "i1", value: human }], error: null }),
      ),
    ).toMatchObject({ kind: "result", interrupts: [{ id: "i1", value: human }] });
    expect(
      taskFrameFromChunk(...tasksEvent({ id: "t4", name: "draft", interrupts: [], error: "boom" })),
    ).toMatchObject({ kind: "result", error: "boom" });
  });
});

describe("taskFramesFromHistory", () => {
  it("treats tasks before the newest checkpoint as finished and keeps the newest pause", () => {
    const history = [
      { tasks: [{ id: "t3", name: "approve", interrupts: [{ id: "i1", value: human }] }] },
      { tasks: [{ id: "t2", name: "route", interrupts: [] }] },
      { tasks: [{ id: "t1", name: "prepare", result: { ticket: "x" }, interrupts: [] }] },
      { tasks: [{ id: "t0", name: "__start__", result: {}, interrupts: [] }] },
    ];
    const runs = foldGraphRun(taskFramesFromHistory(history), false);
    expect(Object.keys(runs)).toEqual(["prepare", "route", "approve"]);
    expect(runs.prepare).toMatchObject({ status: "done", result: { ticket: "x" } });
    expect(runs.route?.status).toBe("done");
    expect(runs.approve).toMatchObject({ status: "paused", interrupts: [{ id: "i1" }] });
  });

  it("treats a resumed pause in an older checkpoint as done", () => {
    const history = [
      { tasks: [] },
      { tasks: [{ id: "t4", name: "draft", result: { reply: "Hi" }, interrupts: [] }] },
      { tasks: [{ id: "t3", name: "approve", interrupts: [{ id: "i1", value: human }] }] },
    ];
    const runs = foldGraphRun(taskFramesFromHistory(history), false);
    expect(runs.approve).toMatchObject({ status: "done", interrupts: [] });
    expect(runs.draft?.status).toBe("done");
  });

  it("leaves a newest unfinished task pending", () => {
    const runs = foldGraphRun(taskFramesFromHistory([{ tasks: [{ id: "t1", name: "draft", interrupts: [] }] }]), false);
    expect(runs.draft?.status).toBe("pending");
  });
});

describe("foldGraphRun", () => {
  it("marks a started task running only while a run is active", () => {
    const frames: TaskFrame[] = [{ kind: "start", id: "t1", name: "draft" }];
    expect(foldGraphRun(frames, true).draft?.status).toBe("running");
    expect(foldGraphRun(frames, false).draft?.status).toBe("pending");
  });

  it("merges history and live replay of the same task and counts reruns", () => {
    const frames: TaskFrame[] = [
      { kind: "start", id: "t1", name: "approve" },
      { kind: "result", id: "t1", name: "approve", interrupts: [{ id: "i1", value: human }] },
      { kind: "start", id: "t1", name: "approve", input: { a: 1 } },
      { kind: "result", id: "t1", name: "approve", result: { owner: "Sam" }, interrupts: [] },
      { kind: "start", id: "t2", name: "prepare" },
      { kind: "result", id: "t2", name: "prepare", interrupts: [] },
      { kind: "start", id: "t3", name: "prepare" },
    ];
    const runs = foldGraphRun(frames, true);
    expect(runs.approve).toMatchObject({ status: "done", runs: 1, result: { owner: "Sam" }, input: { a: 1 } });
    expect(runs.prepare).toMatchObject({ status: "running", runs: 2, taskId: "t3" });
  });

  it("shows a resumed pause as running until its result arrives", () => {
    const frames: TaskFrame[] = [
      { kind: "start", id: "t1", name: "approve" },
      { kind: "result", id: "t1", name: "approve", interrupts: [{ id: "i1", value: human }] },
      { kind: "start", id: "t1", name: "approve" },
    ];
    expect(foldGraphRun(frames, true).approve).toMatchObject({ status: "running", interrupts: [] });
  });

  it("keeps a finished task done when its start replays", () => {
    const frames: TaskFrame[] = [
      { kind: "start", id: "t1", name: "draft" },
      { kind: "result", id: "t1", name: "draft", result: "ok", interrupts: [] },
      { kind: "start", id: "t1", name: "draft" },
    ];
    expect(foldGraphRun(frames, true).draft?.status).toBe("done");
  });
});

describe("graphRequests", () => {
  it("splits human answers from agent-node approvals", () => {
    const runs = foldGraphRun(
      [
        { kind: "start", id: "t1", name: "draft" },
        { kind: "result", id: "t1", name: "draft", interrupts: [{ id: "i2", value: { actionRequests: [] } }] },
      ],
      false,
    );
    expect(
      graphRequests(
        [
          { id: "i1", value: human },
          { id: "i2", value: { actionRequests: [] } },
        ],
        runs,
      ),
    ).toEqual([
      { kind: "human", interruptId: "i1", nodeId: "approve", prompt: "Owner?" },
      { kind: "approval", interruptId: "i2", nodeId: "draft", value: { actionRequests: [] } },
    ]);
  });

  it("carries a human step's choices and whether it takes more than one", () => {
    const choosing = { ...human, choices: ["a", "b"], multiple: true };
    expect(graphRequests([{ id: "i1", value: choosing }], {})).toEqual([
      { kind: "human", interruptId: "i1", nodeId: "approve", prompt: "Owner?", choices: ["a", "b"], multiple: true },
    ]);
  });
});

describe("isHumanRequest", () => {
  it("still recognizes a request that carries fields this client does not know", () => {
    const request = { type: "graph.human", nodeId: "ask", prompt: "Go?", fields: [{ name: "why" }], evidence: [] };
    expect(isHumanRequest(request)).toBe(true);
  });
});

describe("graph topology", () => {
  it("draws branch cases and default as labeled edges", () => {
    expect(graphEdges(spec())).toEqual(
      expect.arrayContaining([
        { id: "route->approve", from: "route", to: "approve", label: 'ticket contains "urgent"' },
        { id: "route->draft", from: "route", to: "draft", label: "otherwise" },
      ]),
    );
  });

  it("ranks nodes by longest path from start so every edge points forward", () => {
    const layout = graphLayout(spec());
    const x = Object.fromEntries(layout.nodes.map((n) => [n.id, n.x]));
    expect(x.start).toBeLessThan(x.prepare!);
    expect(x.prepare).toBeLessThan(x.route!);
    expect(x.route).toBeLessThan(x.approve!);
    expect(x.approve).toBeLessThan(x.draft!);
    expect(x.end).toBeGreaterThan(x.draft!);
    expect(layout.nodes.find((n) => n.id === "approve")).toMatchObject({ type: "human", label: "Approve" });
  });

  it("moves a node aside when an edge skips over its rank", () => {
    const layout = graphLayout(spec(), "down");
    const at = Object.fromEntries(layout.nodes.map((n) => [n.id, n]));
    // route -> draft skips approve's rank; the edge runs straight down from route.
    expect(at.approve!.x).not.toBe(at.route!.x);
    expect(layout.nodes.map((n) => n.id)).not.toContain("route->draft@4");
  });

  it("flows downward when asked", () => {
    const layout = graphLayout(spec(), "down");
    const y = Object.fromEntries(layout.nodes.map((n) => [n.id, n.y]));
    expect(layout.direction).toBe("down");
    expect(y.start).toBeLessThan(y.prepare!);
    expect(y.draft).toBeLessThan(y.end!);
  });

  it("keeps a loop back to an earlier node from moving it", () => {
    const parsed = parseGraphSpec({
      id: "loop",
      name: "Loop",
      nodes: [
        { id: "a", type: "transform", set: { n: 1 } },
        { id: "check", type: "branch", cases: [{ when: { path: "n", op: "lt", value: 3 }, to: "a" }], default: "end" },
      ],
      edges: [
        { from: "start", to: "a" },
        { from: "a", to: "check" },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const x = Object.fromEntries(graphLayout(parsed.spec).nodes.map((n) => [n.id, n.x]));
    expect(x.a).toBeLessThan(x.check!);
  });
});

describe("traversedEdges", () => {
  const ran = (id: string, name: string): TaskFrame[] => [
    { kind: "start", id, name },
    { kind: "result", id, name, interrupts: [] },
  ];

  it("lights the branch case taken, not the default reached another way", () => {
    const frames = [...ran("t1", "prepare"), ...ran("t2", "route"), ...ran("t3", "approve"), ...ran("t4", "draft")];
    const taken = traversedEdges(frames, graphEdges(spec()), true);
    expect([...taken].sort()).toEqual(
      ["approve->draft", "draft->end", "prepare->route", "route->approve", "start->prepare"].sort(),
    );
  });

  it("ignores a live replay of tasks history already holds", () => {
    const history = [...ran("t1", "prepare"), ...ran("t2", "route")];
    const frames = [...history, ...history];
    expect(traversedEdges(frames, graphEdges(spec()), false).has("prepare->route")).toBe(true);
  });

  it("does not leave a paused node", () => {
    const frames: TaskFrame[] = [
      ...ran("t1", "prepare"),
      ...ran("t2", "route"),
      { kind: "start", id: "t3", name: "approve" },
      { kind: "result", id: "t3", name: "approve", interrupts: [{ id: "i1", value: human }] },
    ];
    const taken = traversedEdges(frames, graphEdges(spec()), false);
    expect(taken.has("route->approve")).toBe(true);
    expect(taken.has("approve->draft")).toBe(false);
    expect(taken.has("draft->end")).toBe(false);
  });
});

describe("agentNodeNamespace", () => {
  it("matches the checkpoint namespace LangGraph gives a node's task", () => {
    expect(agentNodeNamespace({ nodeId: "draft", taskId: "abc" })).toEqual(["draft:abc"]);
    expect(agentNodeNamespace({ nodeId: "draft", nodeName: "draft.item", taskId: "xyz" })).toEqual(["draft.item:xyz"]);
  });
});

describe("foreach, join, and compound branch projections", () => {
  it("folds foreach internal tasks into per-item progress, hides internal nodes, and keeps collected errors done", () => {
    const history = [
      { tasks: [] },
      { tasks: [{ id: "tc", name: "each.collect", result: { out: [{ item: "a", value: 1 }, { item: "b", error: "bad" }] }, interrupts: [] }] },
      {
        tasks: [
          {
            id: "ti0",
            name: "each.item",
            path: ["__pregel_push", 0, false],
            // A successful item that happens to carry its own `error` field is not marked failed.
            result: { _foreach_each: { index: 0, entry: { item: "a", error: "from-earlier", value: 1 } } },
            interrupts: [],
          },
          {
            id: "ti1",
            name: "each.item",
            path: ["__pregel_push", 1, false],
            result: { _foreach_each: { index: 1, entry: { item: "b", error: "bad" }, error: "bad" } },
            interrupts: [],
          },
          {
            id: "thold",
            name: "each.hold",
            result: {},
            interrupts: [],
          },
        ],
      },
      { tasks: [{ id: "td", name: "each", result: { _foreach_each: { reset: true } }, interrupts: [] }] },
    ];
    const runs = foldGraphRun(taskFramesFromHistory(history), false);
    expect(Object.keys(runs)).toEqual(["each"]);
    expect(runs.each).toMatchObject({
      status: "done",
      runs: 1,
      progress: { total: 2, done: 1, failed: 1, paused: 0, running: 0 },
    });
    expect(runs.each?.items?.map((i) => ({ index: i.index, collectedError: i.collectedError }))).toEqual([
      { index: 0, collectedError: undefined },
      { index: 1, collectedError: "bad" },
    ]);

    // Dispatch alone (before any .item frame arrives) stays running instead of flashing done.
    const midDispatch = foldGraphRun(
      [
        { kind: "start", id: "td", name: "each" },
        { kind: "result", id: "td", name: "each", result: { _foreach_each: { reset: true } }, interrupts: [] },
      ],
      true,
    );
    expect(midDispatch.each?.status).toBe("running");
  });

  it("recovers paused foreach item labels from task.path + values after reload", () => {
    const parsed = parseGraphSpec({
      id: "fe",
      name: "FE",
      nodes: [
        {
          id: "each",
          type: "foreach",
          items: "input.emails",
          as: "email",
          do: { type: "agent", prompt: "Handle {{email.subject}}" },
          output: "out",
        },
      ],
      edges: [{ from: "start", to: "each" }, { from: "each", to: "end" }],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const history = [
      {
        tasks: [
          {
            id: "ti0",
            name: "each.item",
            path: ["__pregel_push", 0, false],
            interrupts: [{ id: "int-0", value: { actionRequests: [] } }],
          },
          {
            id: "ti1",
            name: "each.item",
            path: ["__pregel_push", 1, false],
            interrupts: [{ id: "int-1", value: { actionRequests: [] } }],
          },
        ],
      },
      { tasks: [{ id: "td", name: "each", result: {}, interrupts: [] }] },
    ];
    const runs = foldGraphRun(taskFramesFromHistory(history), false);
    const reqs = graphRequests(
      [
        { id: "int-0", value: { actionRequests: [] } },
        { id: "int-1", value: { actionRequests: [] } },
      ],
      runs,
      parsed.spec,
      { input: { emails: [{ subject: "Alpha" }, { subject: "Beta" }] } },
    );
    expect(reqs).toEqual([
      { kind: "approval", interruptId: "int-0", nodeId: "each", itemIndex: 0, itemLabel: "Alpha", value: { actionRequests: [] } },
      { kind: "approval", interruptId: "int-1", nodeId: "each", itemIndex: 1, itemLabel: "Beta", value: { actionRequests: [] } },
    ]);
  });

  it("ignores join holds in run count and lights all parallel incoming edges into a join and outgoing from foreach", () => {
    const parsed = parseGraphSpec({
      id: "par",
      name: "Par",
      nodes: [
        { id: "a", type: "transform", set: { x: 1 } },
        { id: "each", type: "foreach", items: "input.items", as: "i", do: { type: "transform", set: { v: "{{i}}" } }, output: "out" },
        { id: "both", type: "join" },
        { id: "done", type: "transform", set: { ok: true } },
      ],
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "each" },
        { from: "a", to: "both" },
        { from: "each", to: "both" },
        { from: "both", to: "done" },
        { from: "done", to: "end" },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const frames: TaskFrame[] = [
      { kind: "start", id: "t1", name: "a" },
      { kind: "result", id: "t1", name: "a", result: { x: 1 }, interrupts: [] },
      { kind: "start", id: "t2", name: "each" },
      { kind: "result", id: "t2", name: "each", result: {}, interrupts: [] },
      { kind: "start", id: "th", name: "both" },
      { kind: "result", id: "th", name: "both", result: { _join_holds: { both: true } }, interrupts: [] },
      { kind: "start", id: "t3", name: "each.collect" },
      { kind: "result", id: "t3", name: "each.collect", result: { out: [] }, interrupts: [] },
      { kind: "start", id: "t4", name: "both" },
      { kind: "result", id: "t4", name: "both", result: { _join_holds: { both: false } }, interrupts: [] },
      { kind: "start", id: "t5", name: "done" },
      { kind: "result", id: "t5", name: "done", result: { ok: true }, interrupts: [] },
    ];
    const runs = foldGraphRun(frames, false);
    expect(runs.both).toMatchObject({ status: "done", runs: 1 });
    const taken = traversedEdges(frames, graphEdges(parsed.spec), true, parsed.spec);
    expect([...taken].sort()).toEqual([
      "a->both",
      "both->done",
      "done->end",
      "each->both",
      "start->a",
      "start->each",
    ]);
  });

  it("formats compound AND branch conditions on edges", () => {
    const parsed = parseGraphSpec({
      id: "compound",
      name: "Compound",
      nodes: [
        {
          id: "route",
          type: "branch",
          cases: [
            {
              when: [
                { path: "input.score", op: "gte", value: 0.4 },
                { path: "input.score", op: "lt", value: 0.8 },
              ],
              to: "end",
            },
          ],
          default: "end",
        },
      ],
      edges: [{ from: "start", to: "route" }],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    expect(graphEdges(parsed.spec).find((e) => e.from === "route")?.label).toBe(
      "input.score ≥ 0.4 and input.score < 0.8 / otherwise",
    );
  });

  it("normalizes Send path indexes per foreach when two parallel foreach nodes dispatch in one step", () => {
    const parsed = parseGraphSpec({
      id: "two-fe",
      name: "Two FE",
      nodes: [
        {
          id: "fa",
          type: "foreach",
          items: "input.a",
          as: "x",
          do: { type: "agent", prompt: "{{x.subject}}" },
          output: "oa",
        },
        {
          id: "fb",
          type: "foreach",
          items: "input.b",
          as: "x",
          do: { type: "agent", prompt: "{{x.subject}}" },
          output: "ob",
        },
        { id: "both", type: "join" },
      ],
      edges: [
        { from: "start", to: "fa" },
        { from: "start", to: "fb" },
        { from: "fa", to: "both" },
        { from: "fb", to: "both" },
        { from: "both", to: "end" },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const history = [
      {
        tasks: [
          { id: "a0", name: "fa.item", path: ["__pregel_push", 0, false], result: { _foreach_fa: { index: 0, entry: { item: {}, value: "ok" } } }, interrupts: [] },
          { id: "a1", name: "fa.item", path: ["__pregel_push", 1, false], result: { _foreach_fa: { index: 1, entry: { item: {}, value: "ok" } } }, interrupts: [] },
          { id: "a2", name: "fa.item", path: ["__pregel_push", 2, false], result: { _foreach_fa: { index: 2, entry: { item: {}, value: "ok" } } }, interrupts: [] },
          { id: "b0", name: "fb.item", path: ["__pregel_push", 3, false], interrupts: [{ id: "int-b0", value: { actionRequests: [] } }] },
          { id: "b1", name: "fb.item", path: ["__pregel_push", 4, false], interrupts: [{ id: "int-b1", value: { actionRequests: [] } }] },
        ],
      },
      {
        tasks: [
          { id: "da", name: "fa", result: { _foreach_fa: { reset: true } }, interrupts: [] },
          { id: "db", name: "fb", result: { _foreach_fb: { reset: true } }, interrupts: [] },
        ],
      },
    ];
    const runs = foldGraphRun(taskFramesFromHistory(history), false);
    expect(runs.fb?.items?.map((i) => i.index)).toEqual([0, 1]);
    const reqs = graphRequests(
      [
        { id: "int-b0", value: { actionRequests: [] } },
        { id: "int-b1", value: { actionRequests: [] } },
      ],
      runs,
      parsed.spec,
      { input: { a: [{ subject: "A0" }, { subject: "A1" }, { subject: "A2" }], b: [{ subject: "B0" }, { subject: "B1" }] } },
    );
    expect(reqs.map((r) => (r.kind === "approval" ? [r.nodeId, r.itemIndex, r.itemLabel] : null))).toEqual([
      ["fb", 0, "B0"],
      ["fb", 1, "B1"],
    ]);
  });

  it("keeps an untaken branch -> join edge dark when the branch routed to another path into the join", () => {
    const parsed = parseGraphSpec({
      id: "branch-join",
      name: "Branch Join",
      nodes: [
        { id: "a", type: "transform", set: { av: 1 } },
        {
          id: "b",
          type: "branch",
          cases: [{ when: { path: "input.skip", op: "truthy" }, to: "j" }],
          default: "c",
        },
        { id: "c", type: "transform", set: { cv: 2 } },
        { id: "j", type: "join" },
      ],
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "a", to: "j" },
        { from: "c", to: "j" },
        { from: "j", to: "end" },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const frames: TaskFrame[] = [
      { kind: "start", id: "t1", name: "a" },
      { kind: "result", id: "t1", name: "a", result: { av: 1 }, interrupts: [] },
      { kind: "start", id: "t2", name: "b" },
      { kind: "result", id: "t2", name: "b", result: { _branch_routes: { b: "c" } }, interrupts: [] },
      { kind: "start", id: "t3", name: "c" },
      { kind: "result", id: "t3", name: "c", result: { cv: 2 }, interrupts: [] },
      { kind: "start", id: "t4", name: "j" },
      { kind: "result", id: "t4", name: "j", result: { _join_holds: { j: false } }, interrupts: [] },
    ];
    const taken = traversedEdges(frames, graphEdges(parsed.spec), true, parsed.spec);
    expect(taken.has("b->c")).toBe(true);
    expect(taken.has("c->j")).toBe(true);
    expect(taken.has("a->j")).toBe(true);
    expect(taken.has("b->j")).toBe(false);
  });

  it("treats LangGraph AbortError writes on stopped foreach items as pending rather than failed", () => {
    const history = [
      {
        tasks: [
          {
            id: "i0",
            name: "each.item",
            path: ["__pregel_push", 0, false],
            result: { _foreach_each: { index: 0, entry: { item: "a", value: "ok" } } },
            interrupts: [],
          },
          {
            id: "i1",
            name: "each.item",
            path: ["__pregel_push", 1, false],
            error: { name: "AbortError", message: "This operation was aborted" },
            interrupts: [],
          },
          {
            id: "i2",
            name: "each.item",
            path: ["__pregel_push", 2, false],
            error: { name: "AbortError", message: "This operation was aborted" },
            interrupts: [],
          },
        ],
      },
      {
        tasks: [{ id: "d0", name: "each", result: { _foreach_each: { reset: true } }, interrupts: [] }],
      },
    ];
    const stoppedRuns = foldGraphRun(taskFramesFromHistory(history), false);
    expect(stoppedRuns.each).toMatchObject({
      status: "pending",
      progress: { total: 3, done: 1, failed: 0, paused: 0, running: 0 },
    });
    expect(stoppedRuns.each?.items?.map((i) => i.status)).toEqual(["done", "pending", "pending"]);

    // Live tasks chunk carrying an AbortError (including empty `{}` result) is dropped so the item stays pending.
    expect(
      taskFrameFromChunk({
        id: "i1",
        name: "each.item",
        result: {},
        error: { name: "AbortError", message: "Aborted" },
        interrupts: [],
      }),
    ).toBeUndefined();

    // A real item failure alongside sibling AbortErrors keeps only the real failure.
    const failedHistory = [
      {
        tasks: [
          {
            id: "i0",
            name: "each.item",
            path: ["__pregel_push", 0, false],
            error: { name: "Error", message: "boom" },
            interrupts: [],
          },
          {
            id: "i1",
            name: "each.item",
            path: ["__pregel_push", 1, false],
            error: { name: "AbortError", message: "Aborted" },
            interrupts: [],
          },
        ],
      },
      {
        tasks: [{ id: "d0", name: "each", result: { _foreach_each: { reset: true } }, interrupts: [] }],
      },
    ];
    const failedRuns = foldGraphRun(taskFramesFromHistory(failedHistory), false);
    expect(failedRuns.each).toMatchObject({
      status: "error",
      error: "boom",
      progress: { total: 2, done: 0, failed: 1, paused: 0, running: 0 },
    });
    expect(failedRuns.each?.items?.map((i) => i.status)).toEqual(["error", "pending"]);

    // When a stopped foreach is continued from checkpoint, LangGraph reports re-run tasks with
    // both the stale AbortError and the new result; the result must win over the stale AbortError.
    const continuedHistory = [
      {
        tasks: [
          { id: "c0", name: "each.collect", result: { out: ["a", "b", "c"] }, interrupts: [] },
        ],
      },
      {
        tasks: [
          {
            id: "i0",
            name: "each.item",
            path: ["__pregel_push", 0, false],
            result: { _foreach_each: { index: 0, entry: { item: "a", value: "ok" } } },
            interrupts: [],
          },
          {
            id: "i1",
            name: "each.item",
            path: ["__pregel_push", 1, false],
            error: { name: "AbortError", message: "This operation was aborted" },
            result: { _foreach_each: { index: 1, entry: { item: "b", value: "ok" } } },
            interrupts: [],
          },
          {
            id: "i2",
            name: "each.item",
            path: ["__pregel_push", 2, false],
            error: { name: "AbortError", message: "This operation was aborted" },
            result: { _foreach_each: { index: 2, entry: { item: "c", value: "ok" } } },
            interrupts: [],
          },
        ],
      },
      {
        tasks: [{ id: "d0", name: "each", result: { _foreach_each: { reset: true } }, interrupts: [] }],
      },
    ];
    const continuedRuns = foldGraphRun(taskFramesFromHistory(continuedHistory), false);
    expect(continuedRuns.each).toMatchObject({
      status: "done",
      progress: { total: 3, done: 3, failed: 0, paused: 0, running: 0 },
    });
    expect(continuedRuns.each?.items?.map((i) => i.status)).toEqual(["done", "done", "done"]);

    // Internal `.gate` tasks (deferred gate before `human`) are hidden from frames and runs.
    expect(taskFrameFromChunk({ id: "g0", name: "confirm.gate", input: {} })).toBeUndefined();
    expect(
      taskFramesFromHistory([{ tasks: [{ id: "g0", name: "confirm.gate", result: { _join_holds: { "confirm.gate": false } }, interrupts: [] }] }]),
    ).toEqual([]);

    // A step that genuinely fails with a custom AbortError message keeps its error status and text.
    const genuineAbortRuns = foldGraphRun(
      taskFramesFromHistory([
        {
          tasks: [
            {
              id: "t-fetch",
              name: "fetch",
              error: { name: "AbortError", message: "upstream timed out" },
              interrupts: [],
            },
          ],
        },
      ]),
      false,
    );
    expect(genuineAbortRuns.fetch).toMatchObject({ status: "error", error: "upstream timed out" });
  });
});
