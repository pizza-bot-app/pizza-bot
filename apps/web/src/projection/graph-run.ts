/** Framework-free graph-run projection: spec topology plus per-node status folded from `tasks` stream chunks and checkpoint history. */
import {
  GRAPH_END,
  GRAPH_START,
  graphForwardDag,
  readPath,
  type GraphCondition,
  type GraphHumanRequest,
  type GraphNodeType,
  type GraphSpec,
  type GraphWhen,
} from "@pizza-bot/core";

export type GraphNodeStatus = "idle" | "pending" | "running" | "paused" | "done" | "error";

export interface PendingInterrupt {
  id: string;
  value: unknown;
}

export interface GraphForeachItemRun {
  taskId: string;
  nodeName: string;
  index?: number;
  status: GraphNodeStatus;
  input?: unknown;
  result?: unknown;
  error?: string;
  /** Set when `onError: "collect"` stored an error entry instead of failing the task. */
  collectedError?: string;
  interrupts: PendingInterrupt[];
}

export interface GraphForeachProgress {
  total: number;
  done: number;
  failed: number;
  paused: number;
  running: number;
}

/** One node's latest task, plus how many tasks it has run. */
export interface GraphNodeRun {
  nodeId: string;
  taskId: string;
  status: GraphNodeStatus;
  runs: number;
  input?: unknown;
  result?: unknown;
  error?: string;
  interrupts: PendingInterrupt[];
  /** Latest pass's per-item tasks for a `foreach` node. */
  items?: GraphForeachItemRun[];
  progress?: GraphForeachProgress;
}

export type GraphNodeRuns = Record<string, GraphNodeRun>;

export type TaskFrame =
  | { kind: "start"; id: string; name: string; input?: unknown; path?: unknown[] }
  | {
      kind: "result";
      id: string;
      name: string;
      path?: unknown[];
      result?: unknown;
      error?: string;
      interrupts: PendingInterrupt[];
    };

export type GraphRequest =
  | {
      kind: "human";
      interruptId: string;
      nodeId: string;
      prompt: string;
      choices?: string[];
      multiple?: boolean;
    }
  | {
      kind: "approval";
      interruptId: string;
      nodeId?: string;
      itemIndex?: number;
      itemLabel?: string;
      value: unknown;
    };

interface RawHistoryTask {
  id?: unknown;
  name?: unknown;
  path?: unknown;
  result?: unknown;
  error?: unknown;
  interrupts?: unknown;
}

interface RawHistoryState {
  tasks?: RawHistoryTask[];
}

// LangGraph's own entry task; not a spec node.
const INTERNAL_TASKS = new Set(["__start__", "__end__"]);

function isInternalTask(name: string): boolean {
  return INTERNAL_TASKS.has(name) || name.endsWith(".gate");
}

function parseInternalForeach(name: string): { owner: string; role: "item" | "collect" | "hold" } | undefined {
  if (name.endsWith(".item")) return { owner: name.slice(0, -".item".length), role: "item" };
  if (name.endsWith(".collect")) return { owner: name.slice(0, -".collect".length), role: "collect" };
  if (name.endsWith(".hold")) return { owner: name.slice(0, -".hold".length), role: "hold" };
  return undefined;
}

function isJoinHoldResult(nodeName: string, result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const holds = (result as { _join_holds?: unknown })._join_holds;
  return Boolean(holds && typeof holds === "object" && (holds as Record<string, unknown>)[nodeName] === true);
}

function inputForeachIndex(input: unknown): number | undefined {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const idx = (input as { _foreach_index?: unknown })._foreach_index;
    if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0) return idx;
  }
  return undefined;
}

function resultForeachIndex(owner: string, result: unknown): number | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const update = (result as Record<string, unknown>)[`_foreach_${owner}`];
  if (!update || typeof update !== "object" || Array.isArray(update)) return undefined;
  const idx = (update as { index?: unknown }).index;
  return typeof idx === "number" && Number.isInteger(idx) && idx >= 0 ? idx : undefined;
}

function rawPushPathIndex(path: readonly unknown[] | undefined): number | undefined {
  if (Array.isArray(path) && path[0] === "__pregel_push" && typeof path[1] === "number" && Number.isInteger(path[1])) {
    return path[1];
  }
  return undefined;
}

function collectedItemError(owner: string, result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const update = (result as Record<string, unknown>)[`_foreach_${owner}`];
  if (!update || typeof update !== "object" || Array.isArray(update)) return undefined;
  const err = (update as { error?: unknown }).error;
  return typeof err === "string" && err.length > 0 ? err : undefined;
}

/** A root `tasks` chunk as a frame; an agent node's inner tasks sit at a deeper namespace. */
export function taskFrameFromChunk(chunk: unknown, namespace: readonly string[] = []): TaskFrame | undefined {
  if (namespace.length > 0) return undefined;
  const data = chunk as Record<string, unknown> | undefined;
  if (!data || typeof data.id !== "string" || typeof data.name !== "string") return undefined;
  if (isInternalTask(data.name)) return undefined;
  const path = Array.isArray(data.path) ? data.path : undefined;
  if (!("input" in data)) {
    const aborted = isAbortTaskError(data.error);
    const error = aborted ? undefined : errorText(data.error);
    const interrupts = interruptsOf(data.interrupts);
    // Live abort chunks carry `result: {}` rather than `undefined`; drop them so
    // cancelled queued items stay pending instead of briefly flashing done.
    if (aborted && !hasNonEmptyResult(data.result) && interrupts.length === 0) return undefined;
    return {
      kind: "result",
      id: data.id,
      name: data.name,
      ...(path ? { path } : {}),
      ...(data.result !== undefined ? { result: data.result } : {}),
      ...(error !== undefined ? { error } : {}),
      interrupts,
    };
  }
  return {
    kind: "start",
    id: data.id,
    name: data.name,
    ...(path ? { path } : {}),
    ...(data.input !== undefined ? { input: data.input } : {}),
  };
}

/**
 * Checkpoint history, newest first, as chronological task frames. A task in any
 * checkpoint but the newest has finished, because a later checkpoint exists.
 */
export function taskFramesFromHistory(history: readonly unknown[]): TaskFrame[] {
  const frames: TaskFrame[] = [];
  const states = [...history].reverse() as RawHistoryState[];
  states.forEach((state, index) => {
    const latest = index === states.length - 1;
    for (const task of state?.tasks ?? []) {
      if (typeof task.id !== "string" || typeof task.name !== "string") continue;
      if (isInternalTask(task.name)) continue;
      const path = Array.isArray(task.path) ? task.path : undefined;
      frames.push({ kind: "start", id: task.id, name: task.name, ...(path ? { path } : {}) });
      // An older checkpoint keeps the interrupts its task raised before it was resumed.
      const interrupts = latest ? interruptsOf(task.interrupts) : [];
      const aborted = isAbortTaskError(task.error);
      const error = aborted ? undefined : errorText(task.error);
      // A re-run task after a Stop keeps its old AbortError alongside the new result; the result wins.
      if (
        aborted
          ? hasNonEmptyResult(task.result)
          : !latest || task.result !== undefined || error !== undefined || interrupts.length > 0
      ) {
        frames.push({
          kind: "result",
          id: task.id,
          name: task.name,
          ...(path ? { path } : {}),
          ...(task.result !== undefined ? { result: task.result } : {}),
          ...(error !== undefined ? { error } : {}),
          interrupts,
        });
      }
    }
  });
  return frames;
}

interface FoldedTask {
  taskId: string;
  name: string;
  status: GraphNodeStatus;
  input?: unknown;
  path?: unknown[];
  result?: unknown;
  error?: string;
  interrupts: PendingInterrupt[];
  hold: boolean;
}

/**
 * Folds task frames into each spec node's run state. Frames may repeat across
 * history and live replay; they merge by task id. Internal `foreach` tasks
 * (`<id>.item`, `<id>.collect`) roll up into their owning `<id>` node, and
 * `join` holds do not count as completed runs.
 */
export function foldGraphRun(frames: readonly TaskFrame[], running: boolean): GraphNodeRuns {
  const tasks = new Map<string, FoldedTask>();
  const order: string[] = [];
  for (const frame of frames) {
    let task = tasks.get(frame.id);
    if (!task) {
      task = {
        taskId: frame.id,
        name: frame.name,
        status: "pending",
        interrupts: [],
        hold: false,
      };
      tasks.set(frame.id, task);
      order.push(frame.id);
    }
    if (frame.path !== undefined) task.path = frame.path;
    if (frame.kind === "start") {
      if (frame.input !== undefined) task.input = frame.input;
      // A resumed task re-starts under the same id; only a pause may be reopened,
      // so a replayed start can't un-finish a done task.
      if (task.status === "paused") {
        task.status = "pending";
        task.interrupts = [];
      }
      continue;
    }
    if (frame.result !== undefined) task.result = frame.result;
    if (frame.error !== undefined) task.error = frame.error;
    task.interrupts = frame.interrupts;
    task.hold = isJoinHoldResult(frame.name, frame.result);
    task.status = frame.error !== undefined
      ? "error"
      : frame.interrupts.length > 0
        ? "paused"
        : task.hold
          ? "pending"
          : "done";
  }

  const foreachOwners = new Set<string>();
  for (const taskId of order) {
    const task = tasks.get(taskId)!;
    const internal = parseInternalForeach(task.name);
    if (internal) {
      foreachOwners.add(internal.owner);
      continue;
    }
    if (
      task.result &&
      typeof task.result === "object" &&
      !Array.isArray(task.result) &&
      `_foreach_${task.name}` in task.result
    ) {
      foreachOwners.add(task.name);
    }
  }

  const byNode: GraphNodeRuns = {};
  const foreachPasses = new Map<
    string,
    { runs: number; dispatch?: FoldedTask; items: FoldedTask[]; collect?: FoldedTask }
  >();

  for (const taskId of order) {
    const task = tasks.get(taskId)!;
    const status = task.status === "pending" && running ? "running" : task.status;
    const internal = parseInternalForeach(task.name);

    if (internal) {
      const pass = foreachPasses.get(internal.owner) ?? { runs: 0, items: [] };
      foreachPasses.set(internal.owner, pass);
      if (internal.role === "item") pass.items.push(task);
      else if (internal.role === "collect") pass.collect = task;
      continue;
    }

    if (foreachOwners.has(task.name)) {
      const prev = foreachPasses.get(task.name);
      // Each dispatch starts a fresh pass for this foreach (e.g. inside a loop).
      foreachPasses.set(task.name, {
        runs: (prev?.runs ?? 0) + 1,
        dispatch: task,
        items: [],
      });
      continue;
    }

    const prevRuns = byNode[task.name]?.runs ?? 0;
    const runs = task.hold ? prevRuns : prevRuns + 1;
    byNode[task.name] = {
      nodeId: task.name,
      taskId: task.taskId,
      status,
      runs,
      ...(task.input !== undefined ? { input: task.input } : {}),
      ...(task.result !== undefined && !task.hold ? { result: task.result } : {}),
      ...(task.error !== undefined ? { error: task.error } : {}),
      interrupts: task.interrupts,
    };
  }

  for (const [owner, pass] of foreachPasses) {
    // `__pregel_push` indexes are superstep-global across parallel `foreach` nodes;
    // normalize them against this pass's minimum when live input/result indexes are absent.
    const pushIndexes = pass.items
      .map((t) => rawPushPathIndex(t.path))
      .filter((n): n is number => n !== undefined);
    const minPushIndex = pushIndexes.length > 0 ? Math.min(...pushIndexes) : undefined;
    const items: GraphForeachItemRun[] = pass.items
      .map((t): GraphForeachItemRun => {
        const itemStatus = t.status === "pending" && running ? "running" : t.status;
        const rawPush = rawPushPathIndex(t.path);
        const idx =
          inputForeachIndex(t.input) ??
          resultForeachIndex(owner, t.result) ??
          (rawPush !== undefined && minPushIndex !== undefined ? rawPush - minPushIndex : undefined);
        const collected = collectedItemError(owner, t.result);
        return {
          taskId: t.taskId,
          nodeName: t.name,
          ...(idx !== undefined ? { index: idx } : {}),
          status: itemStatus,
          ...(t.input !== undefined ? { input: t.input } : {}),
          ...(t.result !== undefined ? { result: t.result } : {}),
          ...(t.error !== undefined ? { error: t.error } : {}),
          ...(collected !== undefined ? { collectedError: collected } : {}),
          interrupts: t.interrupts,
        };
      })
      .sort((a, b) => (a.index ?? Number.POSITIVE_INFINITY) - (b.index ?? Number.POSITIVE_INFINITY));

    const progress: GraphForeachProgress = {
      total: items.length,
      done: items.filter((item) => item.status === "done" && item.collectedError === undefined).length,
      failed: items.filter((item) => item.status === "error" || item.collectedError !== undefined).length,
      paused: items.filter((item) => item.status === "paused").length,
      running: items.filter((item) => item.status === "running").length,
    };

    const dispatchStatus = pass.dispatch
      ? pass.dispatch.status === "pending" && running
        ? "running"
        : pass.dispatch.status
      : undefined;
    const collectStatus = pass.collect
      ? pass.collect.status === "pending" && running
        ? "running"
        : pass.collect.status
      : undefined;

    const status: GraphNodeStatus =
      dispatchStatus === "error" || collectStatus === "error" || items.some((i) => i.status === "error")
        ? "error"
        : items.some((i) => i.status === "paused")
          ? "paused"
          : collectStatus === "done"
            ? "done"
            : running
              ? "running"
              : "pending";

    const error = pass.dispatch?.error ?? pass.collect?.error ?? items.find((i) => i.error)?.error;
    const interrupts = [...(pass.dispatch?.interrupts ?? []), ...items.flatMap((i) => i.interrupts)];
    const primary = pass.collect ?? pass.dispatch ?? pass.items[0];
    byNode[owner] = {
      nodeId: owner,
      taskId: primary?.taskId ?? owner,
      status,
      runs: Math.max(pass.runs, 1),
      ...(pass.dispatch?.input !== undefined ? { input: pass.dispatch.input } : {}),
      ...(pass.collect?.result !== undefined ? { result: pass.collect.result } : {}),
      ...(error !== undefined ? { error } : {}),
      interrupts,
      items,
      progress,
    };
  }

  return byNode;
}

/** Splits pending interrupts into `human` answers and agent-node tool approvals. */
export function graphRequests(
  interrupts: readonly PendingInterrupt[],
  runs: GraphNodeRuns,
  spec?: GraphSpec | null,
  values?: Record<string, unknown>,
): GraphRequest[] {
  const ownerOf = new Map<string, { nodeId: string; itemIndex?: number; itemInput?: unknown }>();
  for (const run of Object.values(runs)) {
    if (run.items && run.items.length > 0) {
      for (const item of run.items) {
        for (const interrupt of item.interrupts) {
          ownerOf.set(interrupt.id, {
            nodeId: run.nodeId,
            ...(item.index !== undefined ? { itemIndex: item.index } : {}),
            ...(item.input !== undefined ? { itemInput: item.input } : {}),
          });
        }
      }
    }
    for (const interrupt of run.interrupts) {
      if (!ownerOf.has(interrupt.id)) ownerOf.set(interrupt.id, { nodeId: run.nodeId });
    }
  }
  return interrupts.map((interrupt) => {
    if (isHumanRequest(interrupt.value)) {
      return {
        kind: "human",
        interruptId: interrupt.id,
        nodeId: interrupt.value.nodeId,
        prompt: interrupt.value.prompt,
        ...(Array.isArray(interrupt.value.choices)
          ? { choices: interrupt.value.choices.map(String), multiple: interrupt.value.multiple === true }
          : {}),
      };
    }
    const owner = ownerOf.get(interrupt.id);
    const itemLabel = owner ? resolveForeachItemLabel(owner.nodeId, owner.itemIndex, owner.itemInput, spec, values) : undefined;
    return {
      kind: "approval",
      interruptId: interrupt.id,
      ...(owner ? { nodeId: owner.nodeId } : {}),
      ...(owner?.itemIndex !== undefined ? { itemIndex: owner.itemIndex } : {}),
      ...(itemLabel !== undefined ? { itemLabel } : {}),
      value: interrupt.value,
    };
  });
}

export function resolveForeachItemLabel(
  nodeId: string,
  itemIndex: number | undefined,
  itemInput: unknown,
  spec?: GraphSpec | null,
  values?: Record<string, unknown>,
): string | undefined {
  let rawItem: unknown =
    itemInput && typeof itemInput === "object" && !Array.isArray(itemInput)
      ? (itemInput as { _foreach_item?: unknown })._foreach_item
      : undefined;
  if (rawItem === undefined && itemIndex !== undefined && spec && values) {
    const node = spec.nodes.find((n) => n.id === nodeId);
    if (node?.type === "foreach") {
      const list = readPath(values, node.items);
      if (Array.isArray(list) && itemIndex >= 0 && itemIndex < list.length) rawItem = list[itemIndex];
    }
  }
  if (rawItem !== undefined) return shortItemLabel(rawItem);
  return itemIndex !== undefined ? `Item #${itemIndex + 1}` : undefined;
}

export function shortItemLabel(item: unknown): string {
  if (typeof item === "string") return item.length > 60 ? `${item.slice(0, 57)}…` : item;
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    for (const field of ["label", "title", "subject", "name", "id"]) {
      if (typeof record[field] === "string" && record[field].trim()) {
        const text = record[field].trim();
        return text.length > 60 ? `${text.slice(0, 57)}…` : text;
      }
    }
  }
  const text = JSON.stringify(item) ?? String(item);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

export function isHumanRequest(value: unknown): value is GraphHumanRequest {
  const v = value as Partial<GraphHumanRequest> | null | undefined;
  return v?.type === "graph.human" && typeof v.nodeId === "string" && typeof v.prompt === "string";
}

/** Namespace an agent node's (or foreach agent item's) subgraph frames and checkpoints nest under. */
export function agentNodeNamespace(run: { nodeId: string; taskId: string; nodeName?: string }): string[] {
  return [`${run.nodeName ?? run.nodeId}:${run.taskId}`];
}

export interface GraphLayoutNode {
  id: string;
  type: GraphNodeType | "start" | "end";
  label: string;
  x: number;
  y: number;
}

export interface GraphLayoutEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface GraphLayout {
  direction: GraphDirection;
  nodes: GraphLayoutNode[];
  edges: GraphLayoutEdge[];
}

export type GraphDirection = "right" | "down";

// Spacing between ranks and between nodes within a rank, per flow direction.
const SPACING: Record<GraphDirection, { rank: number; sibling: number }> = {
  right: { rank: 230, sibling: 110 },
  down: { rank: 100, sibling: 230 },
};

/**
 * Layers by longest path from start so every forward edge points down the
 * flow; edges that close a loop are ignored for ranking. `end` takes the last rank.
 */
export function graphLayout(spec: GraphSpec, direction: GraphDirection = "right"): GraphLayout {
  const edges = graphEdges(spec);
  const { forward, order } = graphForwardDag(spec);

  const rank = new Map<string, number>([[GRAPH_START, 0]]);
  for (const id of order) {
    const from = rank.get(id) ?? 0;
    for (const to of forward.get(id) ?? []) rank.set(to, Math.max(rank.get(to) ?? 0, from + 1));
  }
  const lastRank =
    Math.max(0, ...[...rank].filter(([id]) => id !== GRAPH_END).map(([, value]) => value)) + 1;
  rank.set(GRAPH_END, lastRank);

  const ids = [GRAPH_START, ...spec.nodes.map((node) => node.id), GRAPH_END];
  const ranks = new Map<number, string[]>();
  for (const id of ids) {
    const r = rank.get(id) ?? lastRank;
    ranks.set(r, [...(ranks.get(r) ?? []), id]);
  }
  // An edge that skips ranks reserves a slot in each rank it crosses, so it
  // does not run through the nodes there.
  for (const [from, targets] of forward) {
    for (const to of targets) {
      for (let r = rank.get(from)! + 1; r < rank.get(to)!; r++) {
        ranks.get(r)?.push(`${from}->${to}@${r}`);
      }
    }
  }
  const widest = Math.max(...[...ranks.values()].map((members) => members.length));
  const { rank: rankGap, sibling: siblingGap } = SPACING[direction];
  const position = new Map<string, { x: number; y: number }>();
  for (const [r, members] of ranks) {
    const offset = ((widest - members.length) * siblingGap) / 2;
    members.forEach((id, i) => {
      const along = r * rankGap;
      const across = offset + i * siblingGap;
      position.set(id, direction === "right" ? { x: along, y: across } : { x: across, y: along });
    });
  }

  const specNodes = new Map(spec.nodes.map((node) => [node.id, node]));
  return {
    direction,
    nodes: ids.map((id) => {
      const node = specNodes.get(id);
      return {
        id,
        type: node ? node.type : id === GRAPH_START ? "start" : "end",
        label: node ? (node.label ?? node.id) : id === GRAPH_START ? "Start" : "End",
        ...position.get(id)!,
      };
    }),
    edges,
  };
}

/** Plain edges plus each branch's cases and default, labeled by condition. */
export function graphEdges(spec: GraphSpec): GraphLayoutEdge[] {
  const edges: GraphLayoutEdge[] = spec.edges.map((edge) => ({
    id: `${edge.from}->${edge.to}`,
    from: edge.from,
    to: edge.to,
  }));
  for (const node of spec.nodes) {
    if (node.type !== "branch") continue;
    const labels = new Map<string, string[]>();
    for (const branchCase of node.cases) {
      labels.set(branchCase.to, [...(labels.get(branchCase.to) ?? []), whenLabel(branchCase.when)]);
    }
    labels.set(node.default, [...(labels.get(node.default) ?? []), "otherwise"]);
    for (const [to, parts] of labels) {
      edges.push({ id: `${node.id}->${to}`, from: node.id, to, label: parts.join(" / ") });
    }
  }
  return edges;
}

const OP_TEXT: Record<GraphCondition["op"], string> = {
  eq: "=",
  neq: "≠",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  contains: "contains",
  exists: "exists",
  truthy: "is truthy",
  empty: "is empty",
};

export function conditionLabel(condition: GraphCondition): string {
  const op = OP_TEXT[condition.op];
  if (condition.op === "exists" || condition.op === "truthy" || condition.op === "empty") return `${condition.path} ${op}`;
  return `${condition.path} ${op} ${JSON.stringify(condition.value)}`;
}

export function whenLabel(when: GraphWhen): string {
  return Array.isArray(when) ? when.map(conditionLabel).join(" and ") : conditionLabel(when);
}

/**
 * Edges a run went down. A task is reached through the predecessor whose task
 * finished last before it started (or every predecessor that finished before it
 * for a `join`), so a branch's untaken edge stays dark while all parallel
 * branches feeding a `join` light up.
 */
export function traversedEdges(
  frames: readonly TaskFrame[],
  edges: readonly GraphLayoutEdge[],
  finished: boolean,
  spec?: GraphSpec | null,
): Set<string> {
  interface Span {
    name: string;
    start: number;
    end?: number;
    done: boolean;
    branchTarget?: string;
  }
  const joinIds = new Set(spec?.nodes.filter((n) => n.type === "join").map((n) => n.id) ?? []);
  const branchIds = new Set(spec?.nodes.filter((n) => n.type === "branch").map((n) => n.id) ?? []);
  const spans = new Map<string, Span>();
  const foreachActivePass = new Map<string, Span>();

  frames.forEach((frame, seq) => {
    const internal = parseInternalForeach(frame.name);
    if (internal) {
      if (internal.role === "collect" && frame.kind === "result") {
        const ownerSpan = foreachActivePass.get(internal.owner);
        const done = frame.error === undefined && frame.interrupts.length === 0;
        if (ownerSpan && done && !ownerSpan.done) {
          ownerSpan.end = seq;
          ownerSpan.done = true;
        }
      }
      return;
    }

    let span = spans.get(frame.id);
    if (!span) {
      span = { name: frame.name, start: seq, done: false };
      spans.set(frame.id, span);
      if (spec?.nodes.find((n) => n.id === frame.name)?.type === "foreach") {
        foreachActivePass.set(frame.name, span);
      }
    }
    // Foreach completes on its `.collect` frame, not its dispatch frame.
    if (foreachActivePass.get(frame.name) === span) return;
    // History and live replay repeat a task; its first non-hold finishing result counts.
    if (frame.kind === "result" && !span.done) {
      if (isJoinHoldResult(frame.name, frame.result)) return;
      span.end = seq;
      span.done = frame.error === undefined && frame.interrupts.length === 0;
      const route = branchRouteOf(frame.name, frame.result);
      if (route !== undefined) span.branchTarget = route;
    }
  });

  // Fallback when `spec` was not supplied: map any `.collect` results onto the owner's latest span.
  if (!spec) {
    const latestOwnerSpan = new Map<string, Span>();
    for (const span of spans.values()) latestOwnerSpan.set(span.name, span);
    frames.forEach((frame, seq) => {
      const internal = parseInternalForeach(frame.name);
      if (internal?.role === "collect" && frame.kind === "result" && frame.error === undefined && frame.interrupts.length === 0) {
        const ownerSpan = latestOwnerSpan.get(internal.owner);
        if (ownerSpan) {
          ownerSpan.end = seq;
          ownerSpan.done = true;
        }
      }
    });
  }

  const into = new Map<string, GraphLayoutEdge[]>();
  for (const edge of edges) into.set(edge.to, [...(into.get(edge.to) ?? []), edge]);

  const lastBefore = (sources: readonly GraphLayoutEdge[], before: number) => {
    let best: { edge: GraphLayoutEdge; end: number } | undefined;
    for (const edge of sources) {
      for (const span of spans.values()) {
        if (span.name !== edge.from || !span.done || span.end === undefined || span.end >= before) continue;
        if (!best || span.end > best.end) best = { edge, end: span.end };
      }
    }
    return best?.edge;
  };

  const taken = new Set<string>();
  for (const span of spans.values()) {
    const incoming = into.get(span.name) ?? [];
    if (joinIds.has(span.name)) {
      const cutoff = span.end ?? Number.POSITIVE_INFINITY;
      for (const edge of incoming) {
        if (edge.from === GRAPH_START) {
          taken.add(edge.id);
          continue;
        }
        const ran = [...spans.values()].some((candidate) => {
          if (candidate.name !== edge.from || !candidate.done || candidate.end === undefined || candidate.end >= cutoff) {
            return false;
          }
          if (branchIds.has(edge.from) && candidate.branchTarget !== undefined) {
            return candidate.branchTarget === span.name;
          }
          return true;
        });
        if (ran) taken.add(edge.id);
      }
      continue;
    }
    const edge = lastBefore(incoming, span.start) ?? incoming.find((e) => e.from === GRAPH_START);
    if (edge) taken.add(edge.id);
  }
  if (finished) {
    const edge = lastBefore(into.get(GRAPH_END) ?? [], Number.POSITIVE_INFINITY);
    if (edge) taken.add(edge.id);
  }
  return taken;
}

function branchRouteOf(nodeName: string, result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const routes = (result as { _branch_routes?: unknown })._branch_routes;
  if (!routes || typeof routes !== "object" || Array.isArray(routes)) return undefined;
  const target = (routes as Record<string, unknown>)[nodeName];
  return typeof target === "string" ? target : undefined;
}

function interruptsOf(raw: unknown): PendingInterrupt[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((it) => {
    const interrupt = it as { id?: unknown; value?: unknown };
    return typeof interrupt?.id === "string" ? [{ id: interrupt.id, value: interrupt.value }] : [];
  });
}

function hasNonEmptyResult(result: unknown): boolean {
  if (result === undefined || result === null) return false;
  if (typeof result === "object" && !Array.isArray(result)) return Object.keys(result).length > 0;
  return true;
}

const ABORT_MESSAGES = new Set(["", "Aborted", "Run aborted.", "This operation was aborted"]);

/**
 * LangGraph's PregelRunner disposes its cancel listener after the first task in
 * a multi-task superstep settles, so a later Stop (or sibling failure) records
 * `{ name: "AbortError" }` on every unfinished task instead of leaving it pending.
 * Only match standard cancellation messages so a step's own AbortError message stays visible.
 */
function isAbortTaskError(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "object") {
    const { name, message } = raw as { name?: unknown; message?: unknown };
    return (
      name === "AbortError" &&
      (message === undefined || (typeof message === "string" && ABORT_MESSAGES.has(message)))
    );
  }
  if (typeof raw === "string") {
    if (raw === "AbortError") return true;
    if (raw.startsWith("AbortError:")) return ABORT_MESSAGES.has(raw.slice("AbortError:".length).trim());
  }
  return false;
}

function errorText(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string") return raw;
  const message = (raw as { message?: unknown }).message;
  return typeof message === "string" ? message : JSON.stringify(raw);
}
