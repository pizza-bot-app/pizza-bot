import { describe, expect, it } from "vitest";
import {
  GRAPH_REF_MAX_LENGTH,
  GRAPH_SPEC_VERSION,
  earlierJoinsMap,
  graphStateKeys,
  graphSuccessors,
  migrateParallelMerges,
  parseGraphRef,
  parseGraphSpec,
  prepareGraphInput,
  unsynchronizedParallelMerges,
} from "./graph-spec.js";

describe("parseGraphRef", () => {
  it("tells flat user ids from qualified plugin ids", () => {
    expect(parseGraphRef("triage")).toEqual({ source: "user", id: "triage" });
    expect(parseGraphRef("mail-tools/triage")).toEqual({
      source: "plugin",
      id: "mail-tools/triage",
      pluginName: "mail-tools",
      localId: "triage",
    });
  });

  it("refuses anything else", () => {
    for (const bad of ["", "a/b/c", "/triage", "mail/", "Mail/triage", "mail/../x", "mail_x/triage", "../etc"]) {
      expect(parseGraphRef(bad)).toBeUndefined();
    }
    const longPlugin = "p".repeat(GRAPH_REF_MAX_LENGTH);
    expect(parseGraphRef(`${longPlugin}/x`)).toBeUndefined();
  });
});

const valid = {
  id: "triage",
  name: "Triage",
  nodes: [
    { id: "classify", type: "llm", prompt: "Classify {{input.body.text}}", output: "label" },
    {
      id: "route",
      type: "branch",
      cases: [{ when: { path: "label", op: "eq", value: "urgent" }, to: "approve" }],
      default: "end",
    },
    { id: "approve", type: "human", prompt: "Escalate {{input.body.text}}?", output: "decision" },
  ],
  edges: [
    { from: "start", to: "classify" },
    { from: "classify", to: "route" },
    { from: "approve", to: "end" },
  ],
};

function errorsOf(raw: unknown): string[] {
  const parsed = parseGraphSpec(raw);
  return parsed.ok ? [] : parsed.errors;
}

describe("parseGraphSpec", () => {
  it("reads an unversioned spec as version 1 and rejects other versions", () => {
    const parsed = parseGraphSpec(valid);
    expect(parsed.ok && parsed.spec.version).toBe(GRAPH_SPEC_VERSION);
    expect(Object.keys(parsed.ok ? parsed.spec : {})[0]).toBe("version");
    expect(errorsOf({ ...valid, version: 2 })).toEqual([expect.stringContaining("version:")]);
  });

  it("accepts a branching spec and derives successors and state keys", () => {
    const parsed = parseGraphSpec(valid);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(graphSuccessors(parsed.spec).get("route")).toEqual(["approve", "end"]);
    expect(graphStateKeys(parsed.spec)).toEqual(["input", "label", "decision"]);
  });

  it("rejects ids that could escape the graphs directory", () => {
    expect(errorsOf({ ...valid, id: "../etc" })).toEqual([
      expect.stringContaining("id:"),
    ]);
  });

  it("rejects reserved and colliding keys", () => {
    expect(errorsOf({
      ...valid,
      nodes: [{ id: "a", type: "transform", set: { messages: 1 } }],
      edges: [{ from: "start", to: "a" }, { from: "a", to: "end" }],
    })).toEqual([expect.stringContaining("is reserved")]);
    expect(errorsOf({
      ...valid,
      nodes: [{ id: "a", type: "transform", set: { constructor: 1, toString: 2 } }],
      edges: [{ from: "start", to: "a" }, { from: "a", to: "end" }],
    })).toEqual([expect.stringContaining("is reserved"), expect.stringContaining("is reserved")]);
    expect(errorsOf({
      ...valid,
      nodes: [{ id: "a", type: "transform", set: { a: 1 } }],
      edges: [{ from: "start", to: "a" }, { from: "a", to: "end" }],
    })).toEqual(['node id "a" is also a state key']);
  });

  it("reports dangling edges, outgoing edges on a branch, dead ends, and unreachable nodes", () => {
    expect(errorsOf({ ...valid, edges: [...valid.edges, { from: "route", to: "nope" }] })).toEqual([
      'branch "route" routes through its cases, not edges',
      'edge to unknown node "nope"',
    ]);
    expect(errorsOf({
      ...valid,
      nodes: [...valid.nodes, { id: "orphan", type: "transform", set: { x: 1 } }],
    })).toEqual(['node "orphan" has no outgoing edge', 'node "orphan" is unreachable from start']);
  });

  it("requires an edge out of start", () => {
    expect(errorsOf({ ...valid, edges: valid.edges.slice(1) })).toContain("no edge leaves start");
  });

  it("accepts structured llm output and choices read from a state key", () => {
    const spec = {
      id: "pick",
      name: "Pick",
      nodes: [
        { id: "rank", type: "llm", prompt: "Rank", schema: { type: "object" }, output: "ranked" },
        { id: "review", type: "human", prompt: "Pick", choices: "ranked.items", multiple: true, output: "picks" },
      ],
      edges: [
        { from: "start", to: "rank" },
        { from: "rank", to: "review" },
        { from: "review", to: "end" },
      ],
    };
    expect(errorsOf(spec)).toEqual([]);
    expect(errorsOf({ ...spec, nodes: [{ ...spec.nodes[0], schema: { type: "array" } }, spec.nodes[1]] }))
      .toEqual(['node "rank" schema must have type "object"']);
    expect(errorsOf({ ...spec, nodes: [spec.nodes[0], { ...spec.nodes[1], choices: "missing.items" }] }))
      .toEqual(['node "review" takes choices from "missing.items", which no node writes']);
  });

  it("validates decide steps", () => {
    const spec = {
      id: "judge",
      name: "Judge",
      nodes: [{
        id: "judge",
        type: "decide",
        model: "llamacpp:lev",
        questions: {
          urgent: { type: "noul", instructions: "Urgent?", criteria: { true: "an outage" } },
          team: { type: "choice", instructions: "Which?", criteria: { billing: null, technical: null } },
          severity: { type: "score", instructions: "How bad?", criteria: ["low", "high"] },
        },
        output: "triage",
      }],
      edges: [{ from: "start", to: "judge" }, { from: "judge", to: "end" }],
    };
    const parsed = parseGraphSpec(spec);
    expect(parsed.ok && graphStateKeys(parsed.spec)).toEqual(["input", "triage"]);

    const node = spec.nodes[0]!;
    const { model: _model, ...modelless } = node;
    expect(errorsOf({ ...spec, nodes: [modelless] })).toEqual([expect.stringMatching(/^nodes\.0\.model: /)]);
    expect(errorsOf({ ...spec, nodes: [{ ...node, questions: {} }] }))
      .toEqual(["nodes.0.questions: needs at least 1 question"]);
    expect(errorsOf({ ...spec, nodes: [{ ...node, questions: { team: { type: "choice", instructions: "?", criteria: { a: null } } } }] }))
      .toEqual(["nodes.0.questions.team.criteria: needs at least 2 labels"]);
    expect(errorsOf({ ...spec, nodes: [{ ...node, questions: { where: { type: "box", instructions: "Find it" } } }] }))
      .toHaveLength(1);
  });

  it("validates join, foreach, partition, compound when, choiceLabel, and top-level input/output", () => {
    const spec = {
      id: "triage-unread",
      name: "Triage Unread",
      input: {
        limit: { type: "number", label: "Limit", default: 25 },
        folder: { type: "string", required: true },
      },
      output: "summary",
      nodes: [
        { id: "fetch", type: "tool", tool: "mcp:mail:list", args: { limit: "{{input.limit}}" }, output: "emails" },
        {
          id: "threads",
          type: "foreach",
          items: "emails",
          as: "email",
          do: { type: "tool", tool: "mcp:mail:get_thread", args: { id: "{{email.threadId}}" } },
          attach: "thread",
          maxItems: 50,
          concurrency: 4,
          onError: "collect",
          output: "enriched",
        },
        {
          id: "bucket",
          type: "partition",
          items: "enriched",
          as: "e",
          buckets: [
            { name: "high", when: { path: "e.score", op: "gte", value: 0.8 } },
            {
              name: "borderline",
              when: [
                { path: "e.score", op: "gte", value: 0.4 },
                { path: "e.score", op: "lt", value: 0.8 },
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
          as: "item",
          do: { type: "tool", tool: "builtin:create_todo", args: { title: "{{item.subject}}", notes: "Auto" } },
          output: "autoTodos",
        },
        {
          id: "confirm",
          type: "human",
          prompt: "Confirm borderline items",
          choices: "buckets.borderline",
          choiceLabel: "{{subject}} ({{score}})",
          multiple: true,
          output: "confirmed",
        },
        { id: "done", type: "join" },
        { id: "summarize", type: "llm", prompt: "Summarize {{autoTodos}} {{confirmed}}", output: "summary" },
      ],
      edges: [
        { from: "start", to: "fetch" },
        { from: "fetch", to: "threads" },
        { from: "threads", to: "bucket" },
        { from: "bucket", to: "auto_todos" },
        { from: "bucket", to: "confirm" },
        { from: "auto_todos", to: "done" },
        { from: "confirm", to: "done" },
        { from: "done", to: "summarize" },
        { from: "summarize", to: "end" },
      ],
    };
    const parsed = parseGraphSpec(spec);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(graphStateKeys(parsed.spec)).toEqual([
      "input",
      "emails",
      "enriched",
      "buckets",
      "autoTodos",
      "confirmed",
      "summary",
    ]);

    expect(errorsOf({ ...spec, output: "nonexistent" })).toEqual([
      'graph output "nonexistent" is not written by any node',
    ]);
    expect(errorsOf({ ...spec, input: { bad: { type: "number", default: "nope" } } })).toEqual([
      'input "bad" default must be a number',
    ]);
    expect(
      errorsOf({
        id: "bad-foreach",
        name: "Bad Foreach",
        nodes: [
          { id: "seed", type: "transform", set: { list: [1] } },
          {
            id: "loop",
            type: "foreach",
            items: "missing",
            as: "list",
            do: { type: "llm", prompt: "Hi", schema: { type: "array" } },
            output: "out",
          },
        ],
        edges: [{ from: "start", to: "seed" }, { from: "seed", to: "loop" }, { from: "loop", to: "end" }],
      }),
    ).toEqual([
      'node "loop" reads items from "missing", which no node writes',
      'node "loop" item name "list" collides with a state key',
      'node "loop" schema must have type "object"',
    ]);
    expect(
      errorsOf({
        id: "bad-attach",
        name: "Bad Attach",
        nodes: [
          { id: "seed", type: "transform", set: { list: [1] } },
          {
            id: "loop",
            type: "foreach",
            items: "list",
            as: "item",
            attach: "error",
            do: { type: "transform", set: { constructor: 1 } },
            output: "out",
          },
        ],
        edges: [{ from: "start", to: "seed" }, { from: "seed", to: "loop" }, { from: "loop", to: "end" }],
      }),
    ).toEqual([expect.stringContaining('cannot be "error"')]);
    expect(
      errorsOf({
        id: "bad-partition",
        name: "Bad Partition",
        nodes: [
          { id: "seed", type: "transform", set: { list: [] } },
          {
            id: "split",
            type: "partition",
            items: "list",
            as: "item",
            buckets: [
              { name: "high", when: { path: "item", op: "truthy" } },
              { name: "high", when: { path: "item", op: "empty" } },
            ],
            default: "high",
            output: "buckets",
          },
        ],
        edges: [{ from: "start", to: "seed" }, { from: "seed", to: "split" }, { from: "split", to: "end" }],
      }),
    ).toEqual([
      'node "split" has duplicate bucket "high"',
      'node "split" default bucket "high" duplicates a bucket',
    ]);
    expect(
      errorsOf({
        id: "bad-choice-label",
        name: "Bad Choice Label",
        nodes: [{ id: "ask", type: "human", prompt: "?", choiceLabel: "{{x}}", output: "ans" }],
        edges: [{ from: "start", to: "ask" }, { from: "ask", to: "end" }],
      }),
    ).toEqual(['node "ask" sets choiceLabel without choices']);
  });

  it("rejects unsynchronized parallel merges, allows loops and exclusive branches, and migrates old specs", () => {
    const racy = {
      id: "racy",
      name: "Racy",
      nodes: [
        { id: "a", type: "transform", set: { x: 1 } },
        { id: "b", type: "transform", set: { y: 1 } },
        { id: "c", type: "transform", set: { z: 1 } },
        { id: "meet", type: "transform", set: { done: true } },
      ],
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "a", to: "meet" },
        { from: "b", to: "c" },
        { from: "c", to: "meet" },
        { from: "meet", to: "end" },
      ],
    };
    expect(errorsOf(racy)).toEqual(['node "meet" receives parallel paths without a join']);

    const migrated = migrateParallelMerges(racy);
    expect(migrated?.insertedJoins).toEqual(["join_meet"]);
    expect(parseGraphSpec(migrated?.spec).ok).toBe(true);
    // Idempotent on an already-valid spec.
    expect(migrateParallelMerges(migrated?.spec)?.insertedJoins).toEqual([]);

    // Exclusive branch reconvergence is allowed without a join.
    const branchReconverge = {
      id: "exclusive",
      name: "Exclusive",
      nodes: [
        {
          id: "decide",
          type: "branch",
          cases: [{ when: { path: "input.flag", op: "truthy" }, to: "a" }],
          default: "b",
        },
        { id: "a", type: "transform", set: { x: 1 } },
        { id: "b", type: "transform", set: { x: 2 } },
        { id: "after", type: "transform", set: { y: "{{x}}" } },
      ],
      edges: [
        { from: "start", to: "decide" },
        { from: "a", to: "after" },
        { from: "b", to: "after" },
        { from: "after", to: "end" },
      ],
    };
    expect(errorsOf(branchReconverge)).toEqual([]);

    // Exclusive branches that each fork and join internally still reconverge cleanly
    // without a join, even alongside an outer parallel path.
    const nestedExclusive = {
      id: "nested-exclusive",
      name: "Nested Exclusive",
      nodes: [
        { id: "side", type: "transform", set: { s: 1 } },
        {
          id: "kind",
          type: "branch",
          cases: [{ when: { path: "input.a", op: "truthy" }, to: "f1" }],
          default: "f2",
        },
        { id: "f1", type: "transform", set: { p: 1 } },
        { id: "a", type: "transform", set: { av: 1 } },
        { id: "b", type: "transform", set: { bv: 2 } },
        { id: "j1", type: "join" },
        { id: "f2", type: "transform", set: { q: 1 } },
        { id: "c", type: "transform", set: { cv: 1 } },
        { id: "d", type: "transform", set: { dv: 2 } },
        { id: "j2", type: "join" },
        { id: "m", type: "transform", set: { merged: true } },
        { id: "jj", type: "join" },
      ],
      edges: [
        { from: "start", to: "side" },
        { from: "start", to: "kind" },
        { from: "side", to: "jj" },
        { from: "f1", to: "a" },
        { from: "f1", to: "b" },
        { from: "a", to: "j1" },
        { from: "b", to: "j1" },
        { from: "j1", to: "m" },
        { from: "f2", to: "c" },
        { from: "f2", to: "d" },
        { from: "c", to: "j2" },
        { from: "d", to: "j2" },
        { from: "j2", to: "m" },
        { from: "m", to: "jj" },
        { from: "jj", to: "end" },
      ],
    };
    expect(errorsOf(nestedExclusive)).toEqual([]);

    // Loop back-edge is allowed without a join.
    const loop = {
      id: "loop",
      name: "Loop",
      nodes: [
        { id: "work", type: "transform", set: { n: 1 } },
        {
          id: "again",
          type: "branch",
          cases: [{ when: { path: "n", op: "lt", value: 3 }, to: "work" }],
          default: "end",
        },
      ],
      edges: [
        { from: "start", to: "work" },
        { from: "work", to: "again" },
      ],
    };
    expect(errorsOf(loop)).toEqual([]);

    // Multi-entry cycles have no unique DFS back-edge, so migrateParallelMerges skips them
    // regardless of edge order rather than rewriting the file with the wrong join.
    const twoEntryNodes = [
      { id: "a", type: "transform", set: { av: 1 } },
      { id: "b", type: "transform", set: { bv: 1 } },
      { id: "xx", type: "transform", set: { xv: 1 } },
      { id: "c", type: "transform", set: { cv: 1 } },
      {
        id: "br",
        type: "branch",
        cases: [{ when: { path: "input.again", op: "truthy" }, to: "b" }],
        default: "end",
      },
    ];
    const orderAFirst = {
      id: "two-entry-a",
      name: "Two Entry A",
      nodes: twoEntryNodes,
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "xx" },
        { from: "xx", to: "c" },
        { from: "c", to: "br" },
      ],
    };
    const orderBFirst = {
      ...orderAFirst,
      id: "two-entry-b",
      edges: [
        { from: "start", to: "b" },
        { from: "start", to: "a" },
        { from: "a", to: "c" },
        { from: "b", to: "xx" },
        { from: "xx", to: "c" },
        { from: "c", to: "br" },
      ],
    };
    expect(migrateParallelMerges(orderAFirst)).toBeUndefined();
    expect(migrateParallelMerges(orderBFirst)).toBeUndefined();

    // An unrelated two-entry loop elsewhere in the graph does not block migrating a separate parallel merge.
    const unrelatedLoopPlusMerge = {
      id: "unrelated-loop-merge",
      name: "Unrelated Loop Merge",
      nodes: [
        {
          id: "route",
          type: "branch",
          cases: [{ when: { path: "input.a", op: "truthy" }, to: "a" }],
          default: "b",
        },
        { id: "a", type: "transform", set: { av: 1 } },
        { id: "b", type: "transform", set: { bv: 1 } },
        {
          id: "again",
          type: "branch",
          cases: [{ when: { path: "input.loop", op: "truthy" }, to: "a" }],
          default: "fork",
        },
        { id: "fork", type: "transform", set: { f: 1 } },
        { id: "p", type: "transform", set: { pv: 1 } },
        { id: "q", type: "transform", set: { qv: 1 } },
        { id: "merge", type: "transform", set: { done: true } },
      ],
      edges: [
        { from: "start", to: "route" },
        { from: "a", to: "b" },
        { from: "b", to: "again" },
        { from: "fork", to: "p" },
        { from: "fork", to: "q" },
        { from: "p", to: "merge" },
        { from: "q", to: "merge" },
        { from: "merge", to: "end" },
      ],
    };
    const migratedUnrelated = migrateParallelMerges(unrelatedLoopPlusMerge);
    expect(migratedUnrelated?.insertedJoins).toEqual(["join_merge"]);
    expect(parseGraphSpec(migratedUnrelated?.spec).ok).toBe(true);

    // Chained joins compute earlier joins via forward edges without cycling on loop edges.
    const chained = parseGraphSpec({
      id: "chained",
      name: "Chained",
      nodes: [
        { id: "a", type: "transform", set: { x: 1 } },
        { id: "b", type: "transform", set: { y: 1 } },
        { id: "d", type: "transform", set: { z: 1 } },
        { id: "j1", type: "join" },
        { id: "e", type: "transform", set: { w: 1 } },
        { id: "j2", type: "join" },
      ],
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "start", to: "d" },
        { from: "a", to: "j1" },
        { from: "b", to: "j1" },
        { from: "j1", to: "e" },
        { from: "e", to: "j2" },
        { from: "d", to: "j2" },
        { from: "j2", to: "end" },
      ],
    });
    expect(chained.ok).toBe(true);
    if (chained.ok) {
      expect(unsynchronizedParallelMerges(chained.spec)).toEqual([]);
      expect(earlierJoinsMap(chained.spec)).toEqual(new Map([["j1", []], ["j2", ["j1"]]]));
    }
  });

  it("prepares and validates declared graph inputs", () => {
    const spec = {
      input: {
        topic: { type: "string" as const, required: true },
        limit: { type: "number" as const, default: 10 },
        dryRun: { type: "boolean" as const, default: false },
      },
    };
    expect(prepareGraphInput(spec, { topic: "news" })).toEqual({
      ok: true,
      input: { topic: "news", limit: 10, dryRun: false },
    });
    expect(prepareGraphInput(spec, { limit: "ten" })).toEqual({
      ok: false,
      errors: ["input.topic is required", "input.limit must be a number"],
    });
    expect(prepareGraphInput(spec, { trigger: { id: "t1" } }, { strict: false })).toEqual({
      ok: true,
      input: { trigger: { id: "t1" }, limit: 10, dryRun: false },
    });
  });
});
