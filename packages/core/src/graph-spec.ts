/** Declarative graph specs: the serializable shape a trigger runs and the UI renders. */
import { z } from "zod";

export const GRAPH_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// The plugin half is plugin-api's `pluginNameSchema`; the slash keeps plugin ids
// disjoint from user ids, which never contain one.
const PLUGIN_GRAPH_REF_PATTERN = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9_-]{0,63})$/;
export const GRAPH_REF_MAX_LENGTH = 128;

export const GRAPH_BUILTIN_TODO_REFS = [
  "builtin:create_todo",
  "builtin:list_todos",
  "builtin:update_todo",
] as const;
export type GraphBuiltinTodoRef = (typeof GRAPH_BUILTIN_TODO_REFS)[number];

export const FOREACH_DEFAULT_MAX_ITEMS = 50;
export const FOREACH_MAX_ITEMS_LIMIT = 1_000;
export const FOREACH_DEFAULT_CONCURRENCY = 4;
export const FOREACH_MAX_CONCURRENCY = 50;

/** A graph id as triggers and threads hold it: a flat user id, or `<plugin>/<local-id>`. */
export type GraphRef =
  | { source: "user"; id: string }
  | { source: "plugin"; id: string; pluginName: string; localId: string };

export function parseGraphRef(id: string): GraphRef | undefined {
  if (GRAPH_ID_PATTERN.test(id)) return { source: "user", id };
  if (id.length > GRAPH_REF_MAX_LENGTH) return undefined;
  const match = PLUGIN_GRAPH_REF_PATTERN.exec(id);
  return match ? { source: "plugin", id, pluginName: match[1]!, localId: match[2]! } : undefined;
}

export function pluginGraphId(pluginName: string, localId: string): string {
  return `${pluginName}/${localId}`;
}

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// `start`/`end` are edge markers, `input` holds the run input, and a `messages`
// key would be decoded as a chat transcript by the protocol state projection.
// Object.prototype names are refused too: state channels are keyed by plain objects.
const RESERVED_KEYS = new Set(["input", "start", "end", "messages"]);

export const GRAPH_START = "start";
export const GRAPH_END = "end";

const key = z
  .string()
  .regex(KEY_PATTERN, "must start with a letter and use only letters, digits, and _")
  .refine((value) => !RESERVED_KEYS.has(value) && !(value in Object.prototype), "is reserved");

const conditionSchema = z.object({
  path: z.string().min(1),
  op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "contains", "exists", "truthy", "empty"]),
  value: z.unknown().optional(),
});

const whenSchema = z.union([conditionSchema, z.array(conditionSchema).min(1)]);

const base = { id: key, label: z.string().max(120).optional() };

const instructions = z.string().min(1);
// Box questions locate a region in an image; graph state carries no images.
const decisionQuestionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("noul"),
    instructions,
    criteria: z.object({ true: z.unknown().optional(), false: z.unknown().optional() }).strict().optional(),
  }).strict(),
  z.object({
    type: z.literal("choice"),
    instructions,
    criteria: z.record(z.string().min(1), z.unknown()).refine((c) => Object.keys(c).length >= 2, "needs at least 2 labels"),
  }).strict(),
  z.object({ type: z.literal("score"), instructions, criteria: z.array(z.unknown()).min(2).max(10) }).strict(),
]);

const toolBodyFields = {
  type: z.literal("tool"),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
};

const llmBodyFields = {
  type: z.literal("llm"),
  prompt: z.string().min(1),
  system: z.string().optional(),
  model: z.string().optional(),
  /** A JSON Schema object; the reply is parsed into a value of that shape instead of text. */
  schema: z.record(z.string(), z.unknown()).optional(),
};

const agentBodyFields = {
  type: z.literal("agent"),
  prompt: z.string().min(1),
  model: z.string().optional(),
  /** Runs this agent definition instead of the assistant; its pinned model wins over `model`. */
  agentId: z.string().min(1).max(64).optional(),
};

const decideBodyFields = {
  type: z.literal("decide"),
  /** A decision model's `provider:model` id; there is no default decision model. */
  model: z.string().min(1),
  /** Template for what the model judges; the whole run state (or current item inside foreach) when omitted. */
  state: z.string().min(1).optional(),
  questions: z.record(key, decisionQuestionSchema).refine((q) => Object.keys(q).length > 0, "needs at least 1 question"),
};

const foreachBodySchema = z.discriminatedUnion("type", [
  z.object(toolBodyFields),
  z.object(llmBodyFields),
  z.object(agentBodyFields),
  z.object(decideBodyFields),
  z.object({
    type: z.literal("transform"),
    set: z.record(z.string(), z.unknown()).refine((s) => Object.keys(s).length > 0, "needs at least 1 field"),
  }),
]);

const inputFieldSchema = z.object({
  type: z.enum(["string", "number", "boolean", "json"]),
  label: z.string().max(120).optional(),
  description: z.string().max(500).optional(),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
});

const nodeSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("transform"), set: z.record(z.string(), z.unknown()) }),
  z.object({
    ...base,
    type: z.literal("branch"),
    cases: z.array(z.object({ when: whenSchema, to: z.string() })).min(1),
    default: z.string(),
  }),
  z.object({ ...base, type: z.literal("join") }),
  z.object({ ...base, ...toolBodyFields, output: key }),
  z.object({ ...base, ...llmBodyFields, output: key }),
  z.object({ ...base, ...agentBodyFields, output: key }),
  z.object({ ...base, ...decideBodyFields, output: key }),
  z.object({
    ...base,
    type: z.literal("foreach"),
    items: z.string().min(1),
    as: key,
    do: foreachBodySchema,
    /** For plain-object items, merges the step's result onto each item under this key. */
    attach: key.refine((value) => value !== "error", 'cannot be "error"').optional(),
    maxItems: z.number().int().min(1).max(FOREACH_MAX_ITEMS_LIMIT).optional(),
    concurrency: z.number().int().min(1).max(FOREACH_MAX_CONCURRENCY).optional(),
    onError: z.enum(["fail", "collect"]).optional(),
    output: key,
  }),
  z.object({
    ...base,
    type: z.literal("partition"),
    items: z.string().min(1),
    as: key,
    buckets: z.array(z.object({ name: key, when: whenSchema })).min(1),
    default: key.optional(),
    output: key,
  }),
  z.object({
    ...base,
    type: z.literal("human"),
    prompt: z.string().min(1),
    /** Path to an array in state; the answer picks from it instead of free text. */
    choices: z.string().min(1).optional(),
    /** Optional template rendered against each choice item for its checkbox/radio label. */
    choiceLabel: z.string().min(1).optional(),
    multiple: z.boolean().optional(),
    output: key,
  }),
]);

/** Bump on a breaking change to the file format; unversioned files are v1. */
export const GRAPH_SPEC_VERSION = 1;

const specSchema = z.object({
  version: z.literal(GRAPH_SPEC_VERSION).default(GRAPH_SPEC_VERSION),
  id: z.string().regex(GRAPH_ID_PATTERN, "must be lowercase letters, digits, - or _"),
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  input: z.record(z.string(), inputFieldSchema).optional(),
  output: key.optional(),
  nodes: z.array(nodeSchema).min(1),
  edges: z.array(z.object({ from: z.string(), to: z.string() })),
});

export type GraphCondition = z.infer<typeof conditionSchema>;
export type GraphWhen = z.infer<typeof whenSchema>;
export type GraphDecisionQuestion = z.infer<typeof decisionQuestionSchema>;
export type GraphForeachBody = z.infer<typeof foreachBodySchema>;
export type GraphInputField = z.infer<typeof inputFieldSchema>;
export type GraphNodeSpec = z.infer<typeof nodeSchema>;
export type GraphNodeType = GraphNodeSpec["type"];
export type GraphEdgeSpec = z.infer<typeof specSchema>["edges"][number];
export type GraphSpec = z.infer<typeof specSchema>;

/** A spec as `GET /graphs` lists it, with where it comes from; plugin graphs are read-only. */
export type ListedGraph = GraphSpec & ({ source: "user" } | { source: "plugin"; pluginName: string });

export type GraphSpecParse =
  | { ok: true; spec: GraphSpec }
  | { ok: false; errors: string[] };

export function parseGraphSpec(raw: unknown): GraphSpecParse {
  const parsed = specSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) =>
        issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
      ),
    };
  }
  const errors = graphTopologyErrors(parsed.data);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, spec: parsed.data };
}

/**
 * Applies declared input defaults and (when `strict`, the default for manual runs)
 * checks required fields and primitive types. Extra keys pass through untouched.
 */
export function prepareGraphInput(
  spec: Pick<GraphSpec, "input">,
  rawInput: Record<string, unknown>,
  options: { strict?: boolean } = {},
): { ok: true; input: Record<string, unknown> } | { ok: false; errors: string[] } {
  const fields = spec.input;
  if (!fields || Object.keys(fields).length === 0) return { ok: true, input: { ...rawInput } };
  const strict = options.strict ?? true;
  const out: Record<string, unknown> = { ...rawInput };
  const errors: string[] = [];
  for (const [name, field] of Object.entries(fields)) {
    if (out[name] === undefined && field.default !== undefined) out[name] = field.default;
    if (!strict) continue;
    const value = out[name];
    const missing = value === undefined || value === null || (field.type === "string" && value === "");
    if (missing) {
      if (field.required) errors.push(`input.${name} is required`);
      continue;
    }
    if (!matchesInputType(field.type, value)) {
      errors.push(`input.${name} must be a ${field.type}`);
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, input: out };
}

function matchesInputType(type: GraphInputField["type"], value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "json":
      return value !== undefined;
  }
}

/** Successors of each node; a branch's successors come from its cases and default. */
export function graphSuccessors(spec: GraphSpec): Map<string, string[]> {
  const next = new Map<string, string[]>([[GRAPH_START, []]]);
  for (const node of spec.nodes) {
    next.set(node.id, node.type === "branch" ? branchTargets(node) : []);
  }
  for (const edge of spec.edges) next.get(edge.from)?.push(edge.to);
  return next;
}

/** State keys a run writes, in declaration order. `input` is always first. */
export function graphStateKeys(spec: GraphSpec): string[] {
  const keys = new Set<string>(["input"]);
  for (const node of spec.nodes) {
    if (node.type === "transform") for (const k of Object.keys(node.set)) keys.add(k);
    else if (node.type !== "branch" && node.type !== "join") keys.add(node.output);
  }
  return [...keys];
}

export interface GraphForwardDag {
  /** Outgoing edges per node with cycle-closing back-edges omitted. */
  forward: Map<string, string[]>;
  /** Topological order over nodes reachable from `start` (excluding `end` if unreached). */
  order: string[];
}

/**
 * Depth-first post-order from `start` omitting back-edges (edges to an open ancestor).
 * Shared by layout, parallel-merge validation, and join ordering so all three agree on loops.
 */
export function graphForwardDag(spec: GraphSpec): GraphForwardDag {
  const next = graphSuccessors(spec);
  const postOrder: string[] = [];
  const state = new Map<string, "open" | "closed">();
  const forward = new Map<string, string[]>();
  const visit = (id: string) => {
    state.set(id, "open");
    const kept: string[] = [];
    for (const to of next.get(id) ?? []) {
      if (state.get(to) === "open") continue;
      if (!kept.includes(to)) kept.push(to);
      if (!state.has(to)) visit(to);
    }
    forward.set(id, kept);
    state.set(id, "closed");
    postOrder.push(id);
  };
  visit(GRAPH_START);
  return { forward, order: postOrder.reverse() };
}

/** For each `join` node, the ids of all other `join` nodes that can reach it via forward edges. */
export function earlierJoinsMap(spec: GraphSpec): Map<string, string[]> {
  const { forward } = graphForwardDag(spec);
  const joins = spec.nodes.filter((n) => n.type === "join").map((n) => n.id);
  const earlier = new Map<string, string[]>(joins.map((id) => [id, []]));
  for (const source of joins) {
    const seen = new Set<string>();
    const stack = [...(forward.get(source) ?? [])];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      if (id !== source && earlier.has(id)) earlier.get(id)!.push(source);
      for (const to of forward.get(id) ?? []) stack.push(to);
    }
  }
  return earlier;
}

/**
 * Non-`join` nodes that can receive concurrent activations from a parallel fork
 * (a non-`branch` node with 2+ distinct forward outgoing edges). Loop entries and
 * exclusive `branch` reconvergence are excluded.
 */
export function unsynchronizedParallelMerges(spec: GraphSpec): string[] {
  const { forward, order } = graphForwardDag(spec);
  const nodes = new Map(spec.nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, string[]>();
  for (const [from, targets] of forward) {
    for (const to of targets) {
      const list = incoming.get(to) ?? [];
      list.push(from);
      incoming.set(to, list);
    }
  }
  const flagged = new Set<string>();

  for (const fork of order) {
    if (nodes.get(fork)?.type === "branch") continue;
    const targets = forward.get(fork) ?? [];
    if (targets.length < 2) continue;

    // Propagate branch-origin tokens in topological order; a `join` (or an already
    // flagged merge) collapses its incoming tokens so downstream branches don't cascade.
    const tokens = new Map<string, Set<string>>();
    for (const target of targets) {
      if (target === GRAPH_END) continue;
      tokens.set(target, new Set([target]));
    }
    const startIndex = order.indexOf(fork);
    for (let i = startIndex + 1; i < order.length; i++) {
      const id = order[i]!;
      if (id === GRAPH_END) continue;
      const preds = incoming.get(id) ?? [];
      const fromPreds: Array<Set<string>> = [];
      for (const pred of preds) {
        if (pred === fork) {
          fromPreds.push(new Set([id]));
        } else {
          const predTokens = tokens.get(pred);
          if (predTokens && predTokens.size > 0) fromPreds.push(predTokens);
        }
      }
      if (fromPreds.length === 0) continue;

      const merged = new Set<string>();
      for (const set of fromPreds) for (const token of set) merged.add(token);

      const node = nodes.get(id);
      if (node?.type === "join") {
        // Only collapse to a fresh token when this join merges 2+ arms of `fork`;
        // a join wholly inside one arm preserves that arm's token so exclusive
        // branches containing internal fork/joins still reconverge cleanly.
        tokens.set(id, merged.size <= 1 ? merged : new Set([`join:${id}`]));
        continue;
      }

      if (fromPreds.length >= 2 && hasDistinctTokensAcross(fromPreds)) {
        flagged.add(id);
        tokens.set(id, new Set([`merge:${id}`]));
        continue;
      }
      tokens.set(id, merged);
    }
  }
  return order.filter((id) => flagged.has(id));
}

function hasDistinctTokensAcross(sets: readonly ReadonlySet<string>[]): boolean {
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      for (const a of sets[i]!) {
        for (const b of sets[j]!) {
          if (a !== b) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Inserts a `join` node ahead of each unsynchronized parallel merge in an older spec.
 * Only touches specs that parse structurally except for missing joins; returns `undefined`
 * if the input is invalid for any other reason, or `{ spec, insertedJoins: [] }` if already valid.
 */
export function migrateParallelMerges(
  raw: unknown,
): { spec: GraphSpec; insertedJoins: string[] } | undefined {
  const parsed = specSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const baseErrors = graphTopologyErrors(parsed.data, { checkParallelMerges: false });
  if (baseErrors.length > 0) return undefined;
  if (unsynchronizedParallelMerges(parsed.data).length === 0) {
    const verified = parseGraphSpec(parsed.data);
    return verified.ok ? { spec: verified.spec, insertedJoins: [] } : undefined;
  }
  // Cycles entered at more than one node have no unique DFS back-edge, so skip
  // auto-migration instead of rewriting the file with an edge-order-dependent join.
  if (hasMultiEntryCycle(parsed.data)) return undefined;

  let current: GraphSpec = parsed.data;
  const insertedJoins: string[] = [];
  const maxSteps = current.nodes.length + 1;
  for (let step = 0; step < maxSteps; step++) {
    const merges = unsynchronizedParallelMerges(current);
    if (merges.length === 0) break;
    const target = merges[0]!;
    const { forward } = graphForwardDag(current);
    const taken = new Set<string>([
      ...current.nodes.map((node) => node.id),
      ...graphStateKeys(current),
      ...RESERVED_KEYS,
    ]);
    const joinId = uniqueJoinId(target, taken);
    const isForwardToTarget = (from: string) => (forward.get(from) ?? []).includes(target);

    const nodes: GraphNodeSpec[] = current.nodes.map((node) => {
      if (node.type !== "branch" || !isForwardToTarget(node.id)) return node;
      return {
        ...node,
        cases: node.cases.map((branchCase) =>
          branchCase.to === target ? { ...branchCase, to: joinId } : branchCase,
        ),
        default: node.default === target ? joinId : node.default,
      };
    });
    const targetIndex = nodes.findIndex((node) => node.id === target);
    nodes.splice(targetIndex >= 0 ? targetIndex : nodes.length, 0, { id: joinId, type: "join" });

    const edges: GraphEdgeSpec[] = current.edges.map((edge) =>
      edge.to === target && isForwardToTarget(edge.from) ? { from: edge.from, to: joinId } : edge,
    );
    edges.push({ from: joinId, to: target });

    current = { ...current, nodes, edges };
    insertedJoins.push(joinId);
  }
  const verified = parseGraphSpec(current);
  return verified.ok ? { spec: verified.spec, insertedJoins } : undefined;
}

function hasMultiEntryCycle(spec: GraphSpec): boolean {
  const successors = graphSuccessors(spec);
  const nodeIds = spec.nodes.map((node) => node.id);
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let nextIndex = 0;

  const visit = (id: string) => {
    index.set(id, nextIndex);
    lowlink.set(id, nextIndex);
    nextIndex++;
    stack.push(id);
    onStack.add(id);
    for (const to of successors.get(id) ?? []) {
      if (to === GRAPH_END) continue;
      if (!index.has(to)) {
        visit(to);
        lowlink.set(id, Math.min(lowlink.get(id)!, lowlink.get(to)!));
      } else if (onStack.has(to)) {
        lowlink.set(id, Math.min(lowlink.get(id)!, index.get(to)!));
      }
    }
    if (lowlink.get(id) === index.get(id)) {
      const scc: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === id) break;
      }
      if (scc.length > 1) components.push(scc);
    }
  };

  for (const id of nodeIds) {
    if (!index.has(id)) visit(id);
  }

  for (const scc of components) {
    const members = new Set(scc);
    const entries = new Set<string>();
    for (const [from, targets] of successors) {
      if (members.has(from)) continue;
      for (const to of targets) {
        if (members.has(to)) entries.add(to);
      }
    }
    if (entries.size > 1) return true;
  }
  return false;
}

function uniqueJoinId(target: string, taken: ReadonlySet<string>): string {
  const baseId = `join_${target}`.slice(0, 60);
  if (!taken.has(baseId) && KEY_PATTERN.test(baseId)) return baseId;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const candidate = `${baseId.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(candidate) && KEY_PATTERN.test(candidate)) return candidate;
  }
}

function branchTargets(node: Extract<GraphNodeSpec, { type: "branch" }>): string[] {
  return [...new Set([...node.cases.map((c) => c.to), node.default])];
}

function graphTopologyErrors(
  spec: GraphSpec,
  options: { checkParallelMerges?: boolean } = {},
): string[] {
  const errors: string[] = [];
  const nodes = new Map<string, GraphNodeSpec>();
  for (const node of spec.nodes) {
    if (nodes.has(node.id)) errors.push(`duplicate node id "${node.id}"`);
    nodes.set(node.id, node);
  }
  const isTarget = (id: string) => id === GRAPH_END || nodes.has(id);
  for (const node of spec.nodes) {
    if (node.type === "transform") {
      for (const k of Object.keys(node.set)) {
        const problem = key.safeParse(k).error?.issues[0]?.message;
        if (problem) errors.push(`node "${node.id}" sets "${k}", which ${problem}`);
      }
    } else if (node.type === "foreach" && node.do.type === "transform") {
      for (const k of Object.keys(node.do.set)) {
        if (k in Object.prototype) errors.push(`node "${node.id}" sets "${k}", which is reserved`);
      }
    }
  }
  // LangGraph rejects a node named after a state channel.
  const stateKeys = new Set(graphStateKeys(spec));
  for (const stateKey of stateKeys) {
    if (nodes.has(stateKey)) errors.push(`node id "${stateKey}" is also a state key`);
  }

  if (spec.input) {
    for (const [name, field] of Object.entries(spec.input)) {
      const problem = key.safeParse(name).error?.issues[0]?.message;
      if (problem) errors.push(`input "${name}" ${problem}`);
      if (field.default !== undefined && !matchesInputType(field.type, field.default)) {
        errors.push(`input "${name}" default must be a ${field.type}`);
      }
    }
  }
  if (spec.output !== undefined && !stateKeys.has(spec.output)) {
    errors.push(`graph output "${spec.output}" is not written by any node`);
  }

  for (const node of spec.nodes) {
    if (node.type === "llm" && node.schema && node.schema.type !== "object") {
      errors.push(`node "${node.id}" schema must have type "object"`);
    }
    if (node.type === "human") {
      if (node.choices && !stateKeys.has(node.choices.split(".")[0]!)) {
        errors.push(`node "${node.id}" takes choices from "${node.choices}", which no node writes`);
      }
      if (node.choiceLabel && !node.choices) {
        errors.push(`node "${node.id}" sets choiceLabel without choices`);
      }
    }
    if (node.type === "foreach") {
      if (!stateKeys.has(node.items.split(".")[0]!)) {
        errors.push(`node "${node.id}" reads items from "${node.items}", which no node writes`);
      }
      if (stateKeys.has(node.as)) {
        errors.push(`node "${node.id}" item name "${node.as}" collides with a state key`);
      }
      if (node.do.type === "llm" && node.do.schema && node.do.schema.type !== "object") {
        errors.push(`node "${node.id}" schema must have type "object"`);
      }
    }
    if (node.type === "partition") {
      if (!stateKeys.has(node.items.split(".")[0]!)) {
        errors.push(`node "${node.id}" reads items from "${node.items}", which no node writes`);
      }
      if (stateKeys.has(node.as)) {
        errors.push(`node "${node.id}" item name "${node.as}" collides with a state key`);
      }
      const seenBuckets = new Set<string>();
      for (const bucket of node.buckets) {
        if (seenBuckets.has(bucket.name)) {
          errors.push(`node "${node.id}" has duplicate bucket "${bucket.name}"`);
        }
        seenBuckets.add(bucket.name);
      }
      if (node.default && seenBuckets.has(node.default)) {
        errors.push(`node "${node.id}" default bucket "${node.default}" duplicates a bucket`);
      }
    }
  }

  for (const edge of spec.edges) {
    if (edge.from !== GRAPH_START && !nodes.has(edge.from)) {
      errors.push(`edge from unknown node "${edge.from}"`);
    } else if (nodes.get(edge.from)?.type === "branch") {
      errors.push(`branch "${edge.from}" routes through its cases, not edges`);
    }
    if (!isTarget(edge.to)) errors.push(`edge to unknown node "${edge.to}"`);
  }
  for (const node of nodes.values()) {
    if (node.type !== "branch") continue;
    for (const target of branchTargets(node)) {
      if (!isTarget(target)) errors.push(`branch "${node.id}" targets unknown node "${target}"`);
    }
  }
  if (errors.length > 0) return errors;

  const next = graphSuccessors(spec);
  if ((next.get(GRAPH_START) ?? []).length === 0) errors.push("no edge leaves start");
  for (const node of nodes.values()) {
    if ((next.get(node.id) ?? []).length === 0) errors.push(`node "${node.id}" has no outgoing edge`);
  }
  const reached = new Set<string>();
  const queue = [GRAPH_START];
  while (queue.length > 0) {
    const id = queue.pop()!;
    for (const to of next.get(id) ?? []) {
      if (!reached.has(to)) {
        reached.add(to);
        queue.push(to);
      }
    }
  }
  for (const id of nodes.keys()) {
    if (!reached.has(id)) errors.push(`node "${id}" is unreachable from start`);
  }
  if (errors.length > 0) return errors;

  if (options.checkParallelMerges !== false) {
    for (const id of unsynchronizedParallelMerges(spec)) {
      errors.push(`node "${id}" receives parallel paths without a join`);
    }
  }
  return errors;
}
