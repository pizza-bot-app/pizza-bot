/** Compiles a declarative GraphSpec into a checkpointed LangGraph StateGraph. */
import {
  Annotation,
  END,
  START,
  Send,
  StateGraph,
  interrupt,
  isGraphInterrupt,
  type BaseCheckpointSaver,
  type LangGraphRunnableConfig,
} from "@langchain/langgraph";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  FOREACH_DEFAULT_CONCURRENCY,
  FOREACH_DEFAULT_MAX_ITEMS,
  GRAPH_END,
  GRAPH_START,
  collectTemplateRoots,
  evaluateWhen,
  graphForwardDag,
  graphStateKeys,
  readPath,
  renderText,
  renderValue,
  type DecisionModel,
  type DecisionRequest,
  type GraphChoiceResponse,
  type GraphDecisionQuestion,
  type GraphForeachBody,
  type GraphHumanRequest,
  type GraphNodeSpec,
  type GraphSpec,
} from "@pizza-bot/core";
import { LangGraphThreadGraph, contentText, type CompiledGraph } from "./thread-graph.js";

/** Superstep ceiling for compiled declarative graphs; agent steps keep their own limit in `runAsNode`. */
export const GRAPH_RECURSION_LIMIT = 100;

export interface GraphNodeAgent {
  runAsNode(prompt: string, config: unknown): Promise<string>;
}

/** Resolved per node execution, so model and MCP reloads reach graphs compiled earlier. */
export interface GraphRuntimeDeps {
  checkpointer?: BaseCheckpointSaver;
  agentFor(modelId?: string, agentId?: string): Promise<GraphNodeAgent>;
  modelFor(modelId?: string): Promise<BaseChatModel>;
  decisionModelFor(modelId: string): Promise<DecisionModel>;
  tool(ref: string): StructuredToolInterface | undefined;
}

type GraphState = Record<string, unknown>;
type NodeFn = (state: GraphState, config: LangGraphRunnableConfig) => Promise<GraphState>;

interface JoinArrivalUpdate {
  add?: string[];
  clear?: string[];
}

type ForeachChannelUpdate =
  | { reset: true }
  | { index: number; entry: unknown; error?: string };

interface ForeachSendPayload {
  _foreach_index: number;
  _foreach_item: unknown;
  _foreach_state: GraphState;
}

interface LooseBuilder {
  addNode(id: string, fn: NodeFn, options?: { defer?: boolean }): LooseBuilder;
  addEdge(from: string, to: string): LooseBuilder;
  addConditionalEdges(
    from: string,
    route: (state: GraphState) => string | Array<string | Send>,
    pathMap?: Record<string, string> | string[],
  ): LooseBuilder;
  compile(options: { checkpointer?: BaseCheckpointSaver }): unknown;
}

const JOIN_ARRIVALS_KEY = "_join_arrivals";
const JOIN_HOLDS_KEY = "_join_holds";
const BRANCH_ROUTES_KEY = "_branch_routes";

export function foreachItemNodeId(nodeId: string): string {
  return `${nodeId}.item`;
}

export function foreachCollectNodeId(nodeId: string): string {
  return `${nodeId}.collect`;
}

function foreachHoldNodeId(nodeId: string): string {
  return `${nodeId}.hold`;
}

function humanGateNodeId(nodeId: string): string {
  return `${nodeId}.gate`;
}

function foreachChannelKey(nodeId: string): string {
  return `_foreach_${nodeId}`;
}

function earlierBarriersMap(spec: GraphSpec, barrierIds: ReadonlySet<string>): Map<string, string[]> {
  const { forward } = graphForwardDag(spec);
  const earlier = new Map<string, string[]>([...barrierIds].map((id) => [id, []]));
  for (const source of barrierIds) {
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

export function compileGraphSpec(spec: GraphSpec, deps: GraphRuntimeDeps): LangGraphThreadGraph {
  const joinIds = new Set(spec.nodes.filter((n) => n.type === "join").map((n) => n.id));
  const humanIds = new Set(spec.nodes.filter((n) => n.type === "human").map((n) => n.id));
  // Both `join` and `human` nodes are deferred barriers: sibling autonomous paths
  // (such as a parallel `foreach`) run to completion before a `human` pauses, while
  // any downstream `join` holds until an earlier `human` has been answered.
  const barrierIds = new Set([...joinIds, ...humanIds]);
  const foreachIds = new Set(spec.nodes.filter((n) => n.type === "foreach").map((n) => n.id));
  const earlierBarriers = barrierIds.size > 0 ? earlierBarriersMap(spec, barrierIds) : new Map<string, string[]>();

  const outgoingByFrom = new Map<string, string[]>();
  for (const edge of spec.edges) {
    const list = outgoingByFrom.get(edge.from) ?? [];
    if (!list.includes(edge.to)) list.push(edge.to);
    outgoingByFrom.set(edge.from, list);
  }
  const outgoingBarriersOf = (id: string) => (outgoingByFrom.get(id) ?? []).filter((to) => barrierIds.has(to));
  const startBarriers = outgoingBarriersOf(GRAPH_START);

  const channels: Record<string, unknown> = Object.fromEntries(
    graphStateKeys(spec).map((key) => [
      key,
      // A reducer lets parallel branches write the same key without InvalidUpdateError.
      Annotation<unknown>({ reducer: (_previous: unknown, next: unknown) => next, default: () => undefined }),
    ]),
  );

  if (barrierIds.size > 0) {
    channels[JOIN_ARRIVALS_KEY] = Annotation<Record<string, true>, JoinArrivalUpdate>({
      reducer: (previous, update) => {
        const next = { ...previous };
        for (const id of update.clear ?? []) delete next[id];
        for (const id of update.add ?? []) next[id] = true;
        return next;
      },
      // Keep the default empty so checkpoints written without this channel never
      // mark already-completed `start`-fed barriers as pending on resume.
      default: () => ({}),
    });
    channels[JOIN_HOLDS_KEY] = Annotation<Record<string, boolean>>({
      reducer: (previous, next) => ({ ...previous, ...next }),
      default: () => ({}),
    });
    channels[BRANCH_ROUTES_KEY] = Annotation<Record<string, string>>({
      reducer: (previous, next) => ({ ...previous, ...next }),
      default: () => ({}),
    });
  }

  for (const id of foreachIds) {
    channels[foreachChannelKey(id)] = Annotation<Record<number, unknown>, ForeachChannelUpdate>({
      reducer: (previous, update) => ("reset" in update ? {} : { ...previous, [update.index]: update.entry }),
      default: () => ({}),
    });
  }

  const builder = new StateGraph(
    Annotation.Root(channels as Record<string, ReturnType<typeof Annotation<unknown>>>),
  ) as unknown as LooseBuilder;

  const targetEndpoint = (id: string) => (humanIds.has(id) ? humanGateNodeId(id) : endpoint(id));

  for (const node of spec.nodes) {
    if (node.type === "join") {
      const earlier = earlierBarriers.get(node.id) ?? [];
      const outgoing = outgoingByFrom.get(node.id) ?? [];
      const nextBarriers = outgoingBarriersOf(node.id);
      builder.addNode(
        node.id,
        async (state) => {
          const arrivals = (state[JOIN_ARRIVALS_KEY] as Record<string, true> | undefined) ?? {};
          const hold = earlier.some((other) => Boolean(arrivals[other]));
          if (hold) return { [JOIN_HOLDS_KEY]: { [node.id]: true } };
          return {
            [JOIN_HOLDS_KEY]: { [node.id]: false },
            [JOIN_ARRIVALS_KEY]: {
              clear: [node.id],
              ...(nextBarriers.length > 0 ? { add: nextBarriers } : {}),
            },
          };
        },
        { defer: true },
      );
      const pathMap = Object.fromEntries([
        [node.id, node.id],
        ...outgoing.map((target) => [target, targetEndpoint(target)]),
      ]);
      builder.addConditionalEdges(
        node.id,
        (state) => {
          const holds = (state[JOIN_HOLDS_KEY] as Record<string, boolean> | undefined) ?? {};
          if (holds[node.id]) return node.id;
          return outgoing.length === 1 ? outgoing[0]! : outgoing;
        },
        pathMap,
      );
      continue;
    }

    if (node.type === "human") {
      const gateId = humanGateNodeId(node.id);
      const earlier = earlierBarriers.get(node.id) ?? [];
      const nextBarriers = outgoingBarriersOf(node.id);
      // Keep the `human` node itself non-deferred so its `branch:to:<id>` channel
      // stays EphemeralValue and checkpoints written without a gate still load.
      builder.addNode(
        gateId,
        async (state) => {
          const arrivals = (state[JOIN_ARRIVALS_KEY] as Record<string, true> | undefined) ?? {};
          const hold = earlier.some((other) => Boolean(arrivals[other]));
          return { [JOIN_HOLDS_KEY]: { [gateId]: hold } };
        },
        { defer: true },
      );
      builder.addConditionalEdges(
        gateId,
        (state) => {
          const holds = (state[JOIN_HOLDS_KEY] as Record<string, boolean> | undefined) ?? {};
          return holds[gateId] ? gateId : node.id;
        },
        { [gateId]: gateId, [node.id]: node.id },
      );
      builder.addNode(node.id, async (state) => ({
        ...runHumanStep(node, state),
        [JOIN_ARRIVALS_KEY]: {
          clear: [node.id],
          ...(nextBarriers.length > 0 ? { add: nextBarriers } : {}),
        },
      }));
      continue;
    }

    if (node.type === "foreach") {
      addForeachNodes(builder, node, deps, outgoingBarriersOf(node.id));
      continue;
    }

    if (node.type === "branch") {
      const targets = [...new Set([...node.cases.map((c) => c.to), node.default])];
      const targetsBarrier = targets.some((target) => barrierIds.has(target));
      if (targetsBarrier) {
        builder.addNode(node.id, async (state) => {
          const chosen = node.cases.find((c) => evaluateWhen(c.when, state))?.to ?? node.default;
          return {
            [BRANCH_ROUTES_KEY]: { [node.id]: chosen },
            ...(barrierIds.has(chosen) ? { [JOIN_ARRIVALS_KEY]: { add: [chosen] } } : {}),
          };
        });
        builder.addConditionalEdges(
          node.id,
          (state) => ((state[BRANCH_ROUTES_KEY] as Record<string, string> | undefined)?.[node.id] ?? node.default),
          Object.fromEntries(targets.map((target) => [target, targetEndpoint(target)])),
        );
      } else {
        builder.addNode(node.id, async () => ({}));
        builder.addConditionalEdges(
          node.id,
          (state) => node.cases.find((c) => evaluateWhen(c.when, state))?.to ?? node.default,
          Object.fromEntries(targets.map((target) => [target, targetEndpoint(target)])),
        );
      }
      continue;
    }

    const baseFn = nodeFn(node, deps);
    const nextBarriers = outgoingBarriersOf(node.id);
    builder.addNode(
      node.id,
      nextBarriers.length > 0
        ? async (state, config) => ({
            ...(await baseFn(state, config)),
            [JOIN_ARRIVALS_KEY]: { add: nextBarriers },
          })
        : baseFn,
    );
  }

  for (const edge of spec.edges) {
    // Joins route conditionally (hold vs continue); foreach exits from `.collect`.
    if (joinIds.has(edge.from)) continue;
    const from = foreachIds.has(edge.from) ? foreachCollectNodeId(edge.from) : endpoint(edge.from);
    builder.addEdge(from, targetEndpoint(edge.to));
  }

  const compiled = builder.compile(deps.checkpointer ? { checkpointer: deps.checkpointer } : {});
  const initialGraphState =
    startBarriers.length > 0 ? { [JOIN_ARRIVALS_KEY]: { add: startBarriers } satisfies JoinArrivalUpdate } : undefined;
  return new LangGraphThreadGraph(compiled as CompiledGraph, GRAPH_RECURSION_LIMIT, initialGraphState);
}

function addForeachNodes(
  builder: LooseBuilder,
  node: Extract<GraphNodeSpec, { type: "foreach" }>,
  deps: GraphRuntimeDeps,
  outgoingJoins: string[],
): void {
  const maxItems = node.maxItems ?? FOREACH_DEFAULT_MAX_ITEMS;
  const concurrency = node.concurrency ?? FOREACH_DEFAULT_CONCURRENCY;
  const onError = node.onError ?? "fail";
  const channelKey = foreachChannelKey(node.id);
  const itemNode = foreachItemNodeId(node.id);
  const collectNode = foreachCollectNodeId(node.id);
  const holdNode = foreachHoldNodeId(node.id);
  const neededKeys = collectTemplateRoots(node.do);
  neededKeys.delete(node.as);
  // Keyed per thread so concurrent runs sharing a cached compiled graph keep separate limits.
  const limiters = new Map<string, ConcurrencyLimiter>();

  const limiterFor = (config: LangGraphRunnableConfig) => {
    const key = String(config.configurable?.thread_id ?? "__default__");
    let limiter = limiters.get(key);
    if (!limiter || (limiter.isFailed && limiter.signal !== config.signal)) {
      limiter = new ConcurrencyLimiter(concurrency, config.signal, () => {
        if (limiters.get(key) === limiter) limiters.delete(key);
      });
      limiters.set(key, limiter);
    }
    return limiter;
  };

  builder.addNode(node.id, async (state) => {
    const items = readPath(state, node.items);
    if (!Array.isArray(items)) {
      throw new Error(`Foreach step ${node.id} reads items from ${node.items}, which is not a list.`);
    }
    if (items.length > maxItems) {
      throw new Error(`Foreach step ${node.id} received ${items.length} items, exceeding maxItems (${maxItems}).`);
    }
    return { [channelKey]: { reset: true } };
  });

  // A regular no-op node scheduled alongside Send packets so LangGraph does not
  // release an already-waiting deferred `join` during the dispatch superstep.
  builder.addNode(holdNode, async () => ({}));

  builder.addConditionalEdges(
    node.id,
    (state) => {
      const items = readPath(state, node.items) as unknown[];
      if (items.length === 0) return collectNode;
      const forwarded = pickForwardedState(state, neededKeys);
      const sends = items.map(
        (item, index) =>
          new Send(itemNode, {
            _foreach_index: index,
            _foreach_item: item,
            _foreach_state: forwarded,
          } satisfies ForeachSendPayload),
      );
      return [holdNode, ...sends];
    },
    [holdNode, itemNode, collectNode],
  );

  builder.addNode(itemNode, async (rawPayload, config) => {
    const payload = rawPayload as unknown as ForeachSendPayload;
    const { _foreach_index: index, _foreach_item: item, _foreach_state: forwarded } = payload;
    const itemState: GraphState = { ...forwarded, [node.as]: item };
    const limiter = limiterFor(config);
    const release = await limiter.acquire(config.signal);
    try {
      const value = await runForeachBody(node.id, node.do, item, itemState, deps, config);
      const entry = buildForeachEntry(node.id, item, value, node.attach);
      return { [channelKey]: { index, entry } };
    } catch (error) {
      if (isGraphInterrupt(error)) throw error;
      if (config.signal?.aborted) {
        // Yield a turn when aborted so PregelRunner's abortPromise exits the tick
        // before this rejection can commit an AbortError write to the checkpoint.
        await deferTick();
        throw abortError();
      }
      if (onError !== "collect") {
        limiter.fail();
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      const entry =
        node.attach !== undefined && isPlainObject(item)
          ? { ...item, error: message }
          : { item, error: message };
      return { [channelKey]: { index, entry, error: message } };
    } finally {
      release();
    }
  });

  builder.addEdge(itemNode, collectNode);

  builder.addNode(collectNode, async (state) => {
    const items = readPath(state, node.items) as unknown[];
    const bucket = (state[channelKey] as Record<number, unknown> | undefined) ?? {};
    const ordered = items.map((_, index) => bucket[index]);
    return {
      [node.output]: ordered,
      ...(outgoingJoins.length > 0 ? { [JOIN_ARRIVALS_KEY]: { add: outgoingJoins } } : {}),
    };
  });
}

interface LimiterWaiter {
  grant: () => void;
  abort: () => void;
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function deferTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

class ConcurrencyLimiter {
  private active = 0;
  private failed = false;
  private readonly waiters: LimiterWaiter[] = [];

  constructor(
    private readonly limit: number,
    readonly signal: AbortSignal | undefined,
    private readonly onIdle: () => void,
  ) {}

  get isFailed(): boolean {
    return this.failed;
  }

  /** Stops granting slots to queued waiters after an uncollected failure in `fail` mode. */
  fail(): void {
    this.failed = true;
    for (const waiter of this.waiters.splice(0)) waiter.abort();
    this.maybeIdle();
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.failed || signal?.aborted) {
      return deferTick().then(() => {
        throw abortError();
      });
    }
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.releaseOnce());
    }
    return new Promise<() => void>((resolve, reject) => {
      // Defer abort rejection by one macrotask so PregelRunner's abortPromise wins
      // Promise.race on external Stop without committing AbortError writes to checkpoints,
      // while exception-triggered aborts still drain cleanly without hanging.
      const rejectDeferred = () => {
        setTimeout(() => reject(abortError()), 0);
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        this.maybeIdle();
        rejectDeferred();
      };
      const entry: LimiterWaiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          this.active++;
          resolve(this.releaseOnce());
        },
        abort: () => {
          signal?.removeEventListener("abort", onAbort);
          rejectDeferred();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(entry);
    });
  }

  private releaseOnce(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.failed ? undefined : this.waiters.shift();
      if (next) next.grant();
      else this.maybeIdle();
    };
  }

  private maybeIdle(): void {
    if (this.active === 0 && this.waiters.length === 0) this.onIdle();
  }
}

function endpoint(id: string): string {
  if (id === GRAPH_START) return START;
  if (id === GRAPH_END) return END;
  return id;
}

function runHumanStep(
  node: Extract<GraphNodeSpec, { type: "human" }>,
  state: GraphState,
): GraphState {
  const items = node.choices === undefined ? undefined : readPath(state, node.choices);
  if (items !== undefined && !Array.isArray(items)) {
    throw new Error(`Human step ${node.id} takes choices from ${node.choices}, which is not a list.`);
  }
  const request: GraphHumanRequest = {
    type: "graph.human",
    nodeId: node.id,
    prompt: renderText(node.prompt, state),
    ...(items
      ? {
          choices: items.map((item) => renderChoiceLabel(item, node.choiceLabel)),
          multiple: node.multiple === true,
        }
      : {}),
  };
  const response: unknown = interrupt(request);
  if (!items) return { [node.output]: response };
  // The resume path validated the indexes against the request, so they are in range.
  const { picked, note } = response as GraphChoiceResponse;
  return { [node.output]: { picked: picked.map((index) => items[index]), ...(note ? { note } : {}) } };
}

function nodeFn(
  node: Exclude<GraphNodeSpec, { type: "branch" | "join" | "human" | "foreach" }>,
  deps: GraphRuntimeDeps,
): NodeFn {
  switch (node.type) {
    case "transform":
      return async (state) => renderValue(node.set, state) as GraphState;
    case "tool":
      return async (state, config) => ({
        [node.output]: await runToolStep(node.tool, node.args, state, deps, config),
      });
    case "llm":
      return async (state, config) => ({
        [node.output]: await runLlmStep(node, node.output, state, deps, config),
      });
    case "agent":
      return async (state, config) => ({
        [node.output]: await runAgentStep(node, state, deps, config),
      });
    case "decide":
      return async (state, config) => {
        const judged = node.state === undefined ? stripInternalState(state) : renderValue(node.state, state);
        return {
          [node.output]: await runDecideStep(node.id, node.model, judged, node.questions, state, deps, config),
        };
      };
    case "partition":
      return async (state) => {
        const items = readPath(state, node.items);
        if (!Array.isArray(items)) {
          throw new Error(`Partition step ${node.id} reads items from ${node.items}, which is not a list.`);
        }
        const out: Record<string, unknown[]> = {};
        for (const bucket of node.buckets) out[bucket.name] = [];
        if (node.default) out[node.default] = [];
        const userState = stripInternalState(state);
        for (const item of items) {
          const evalState: GraphState = { ...userState, [node.as]: item };
          const matched = node.buckets.find((bucket) => evaluateWhen(bucket.when, evalState));
          if (matched) out[matched.name]!.push(item);
          else if (node.default) out[node.default]!.push(item);
        }
        return { [node.output]: out };
      };
  }
}

async function runForeachBody(
  nodeId: string,
  body: GraphForeachBody,
  item: unknown,
  itemState: GraphState,
  deps: GraphRuntimeDeps,
  config: LangGraphRunnableConfig,
): Promise<unknown> {
  switch (body.type) {
    case "tool":
      return runToolStep(body.tool, body.args, itemState, deps, config);
    case "llm":
      return runLlmStep(body, `${nodeId}_item`, itemState, deps, config);
    case "agent":
      return runAgentStep(body, itemState, deps, config);
    case "decide": {
      const judged = body.state === undefined ? item : renderValue(body.state, itemState);
      return runDecideStep(nodeId, body.model, judged, body.questions, itemState, deps, config);
    }
    case "transform":
      return renderValue(body.set, itemState);
  }
}

function buildForeachEntry(nodeId: string, item: unknown, value: unknown, attach?: string): unknown {
  if (attach === undefined) return { item, value };
  if (!isPlainObject(item)) {
    throw new Error(`Foreach step ${nodeId} uses attach "${attach}", which requires object items.`);
  }
  return { ...item, [attach]: value };
}

async function runToolStep(
  toolRef: string,
  args: Record<string, unknown> | undefined,
  state: GraphState,
  deps: GraphRuntimeDeps,
  config: LangGraphRunnableConfig,
): Promise<unknown> {
  const tool = deps.tool(toolRef);
  if (!tool) throw new Error(`Tool ${toolRef} is not connected.`);
  const result: unknown = await tool.invoke(renderValue(args ?? {}, state), config);
  return toolOutput(result);
}

async function runLlmStep(
  step: { prompt: string; system?: string | undefined; model?: string | undefined; schema?: Record<string, unknown> | undefined },
  schemaName: string,
  state: GraphState,
  deps: GraphRuntimeDeps,
  config: LangGraphRunnableConfig,
): Promise<unknown> {
  const model = await deps.modelFor(step.model);
  const messages: BaseMessage[] = [];
  if (step.system) messages.push(new SystemMessage(renderText(step.system, state)));
  messages.push(new HumanMessage(renderText(step.prompt, state)));
  if (step.schema) {
    const structured = model.withStructuredOutput(step.schema, { name: schemaName });
    return await structured.invoke(messages, config);
  }
  const reply = await model.invoke(messages, config);
  return contentText(reply.content);
}

async function runAgentStep(
  step: { prompt: string; model?: string | undefined; agentId?: string | undefined },
  state: GraphState,
  deps: GraphRuntimeDeps,
  config: LangGraphRunnableConfig,
): Promise<string> {
  const agent = await deps.agentFor(step.model, step.agentId);
  return await agent.runAsNode(renderText(step.prompt, state), config);
}

async function runDecideStep(
  nodeId: string,
  modelId: string,
  judged: unknown,
  questions: Record<string, GraphDecisionQuestion>,
  state: GraphState,
  deps: GraphRuntimeDeps,
  config: LangGraphRunnableConfig,
): Promise<unknown> {
  const model = await deps.decisionModelFor(modelId);
  const result = await model.decide(
    {
      state: decisionState(nodeId, judged),
      questions: renderQuestions(nodeId, questions, state),
    },
    config.signal ? { signal: config.signal } : {},
  );
  return result.answers;
}

function stripInternalState(state: GraphState): GraphState {
  return Object.fromEntries(Object.entries(state).filter(([k]) => !k.startsWith("_")));
}

function pickForwardedState(state: GraphState, neededKeys: ReadonlySet<string>): GraphState {
  const out: GraphState = {};
  for (const key of neededKeys) {
    if (!key.startsWith("_") && Object.prototype.hasOwnProperty.call(state, key)) {
      out[key] = state[key];
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A whole-value placeholder over a missing path renders `undefined`, which no decision API accepts.
function renderQuestions(
  nodeId: string,
  questions: Record<string, GraphDecisionQuestion>,
  state: GraphState,
): DecisionRequest["questions"] {
  return Object.fromEntries(Object.entries(questions).map(([id, question]) => {
    const instructions = renderText(question.instructions, state);
    switch (question.type) {
      case "noul": {
        const criteria = Object.fromEntries(
          Object.entries(question.criteria ?? {})
            .map(([outcome, value]) => [outcome, renderValue(value, state)])
            .filter(([, value]) => value !== undefined),
        );
        return [id, { type: "noul", instructions, ...(Object.keys(criteria).length > 0 ? { criteria } : {}) }];
      }
      case "choice":
        return [id, {
          type: "choice",
          instructions,
          criteria: Object.fromEntries(
            Object.entries(question.criteria).map(([label, value]) => [label, renderValue(value, state) ?? null]),
          ),
        }];
      case "score":
        return [id, {
          type: "score",
          instructions,
          criteria: question.criteria.map((level, index) => {
            const rendered = renderValue(level, state);
            if (rendered === undefined) {
              throw new Error(`Decision step ${nodeId} question ${id}: score level ${index + 1} rendered empty.`);
            }
            return rendered;
          }),
        }];
    }
  })) as DecisionRequest["questions"];
}

function decisionState(nodeId: string, value: unknown): DecisionRequest["state"] {
  if (value === undefined || value === null) {
    throw new Error(`Decision step ${nodeId} has nothing to judge: its state template rendered empty.`);
  }
  if (typeof value === "string" || typeof value === "object") return value as DecisionRequest["state"];
  return String(value);
}

function renderChoiceLabel(item: unknown, template?: string): string {
  if (template !== undefined && isPlainObject(item)) {
    const rendered = renderText(template, item);
    if (rendered.length > 0) return rendered;
  }
  return choiceLabel(item);
}

function choiceLabel(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const { label, title } = item as { label?: unknown; title?: unknown };
    if (typeof label === "string") return label;
    if (typeof title === "string") return title;
  }
  return JSON.stringify(item) ?? String(item);
}

/** MCP tools answer with text (often JSON) or content blocks; keep structure when there is one. */
function toolOutput(result: unknown): unknown {
  const text = typeof result === "string" ? result : Array.isArray(result) ? contentText(result) : undefined;
  if (text === undefined) return result;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
