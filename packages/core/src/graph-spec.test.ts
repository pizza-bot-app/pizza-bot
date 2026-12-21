import { describe, expect, it } from "vitest";
import { GRAPH_REF_MAX_LENGTH, GRAPH_SPEC_VERSION, graphStateKeys, graphSuccessors, parseGraphRef, parseGraphSpec } from "./graph-spec.js";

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
});
