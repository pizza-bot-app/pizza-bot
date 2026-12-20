/** Compiles a declarative GraphSpec into a checkpointed LangGraph StateGraph. */
import {
  Annotation,
  END,
  START,
  StateGraph,
  interrupt,
  type BaseCheckpointSaver,
  type LangGraphRunnableConfig,
} from "@langchain/langgraph";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  GRAPH_END,
  GRAPH_START,
  evaluateCondition,
  graphStateKeys,
  readPath,
  renderText,
  renderValue,
  type DecisionModel,
  type DecisionRequest,
  type GraphChoiceResponse,
  type GraphDecisionQuestion,
  type GraphHumanRequest,
  type GraphNodeSpec,
  type GraphSpec,
} from "@pizza-bot/core";
import { LangGraphThreadGraph, contentText, type CompiledGraph } from "./thread-graph.js";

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

interface LooseBuilder {
  addNode(id: string, fn: NodeFn): LooseBuilder;
  addEdge(from: string, to: string): LooseBuilder;
  addConditionalEdges(
    from: string,
    route: (state: GraphState) => string,
    pathMap: Record<string, string>,
  ): LooseBuilder;
  compile(options: { checkpointer?: BaseCheckpointSaver }): unknown;
}

export function compileGraphSpec(spec: GraphSpec, deps: GraphRuntimeDeps): LangGraphThreadGraph {
  const channels = Object.fromEntries(
    graphStateKeys(spec).map((key) => [
      key,
      // A reducer lets parallel branches write the same key without InvalidUpdateError.
      Annotation<unknown>({ reducer: (_previous: unknown, next: unknown) => next, default: () => undefined }),
    ]),
  );
  const builder = new StateGraph(Annotation.Root(channels)) as unknown as LooseBuilder;

  for (const node of spec.nodes) builder.addNode(node.id, nodeFn(node, deps));
  for (const edge of spec.edges) builder.addEdge(endpoint(edge.from), endpoint(edge.to));
  for (const node of spec.nodes) {
    if (node.type !== "branch") continue;
    const targets = [...new Set([...node.cases.map((c) => c.to), node.default])];
    builder.addConditionalEdges(
      node.id,
      (state) => node.cases.find((c) => evaluateCondition(c.when, state))?.to ?? node.default,
      Object.fromEntries(targets.map((target) => [target, endpoint(target)])),
    );
  }

  const compiled = builder.compile(deps.checkpointer ? { checkpointer: deps.checkpointer } : {});
  return new LangGraphThreadGraph(compiled as CompiledGraph);
}

function endpoint(id: string): string {
  if (id === GRAPH_START) return START;
  if (id === GRAPH_END) return END;
  return id;
}

function nodeFn(node: GraphNodeSpec, deps: GraphRuntimeDeps): NodeFn {
  switch (node.type) {
    case "transform":
      return async (state) => renderValue(node.set, state) as GraphState;
    case "branch":
      return async () => ({});
    case "tool":
      return async (state, config) => {
        const tool = deps.tool(node.tool);
        if (!tool) throw new Error(`Tool ${node.tool} is not connected.`);
        const result: unknown = await tool.invoke(renderValue(node.args ?? {}, state), config);
        return { [node.output]: toolOutput(result) };
      };
    case "llm":
      return async (state, config) => {
        const model = await deps.modelFor(node.model);
        const messages: BaseMessage[] = [];
        if (node.system) messages.push(new SystemMessage(renderText(node.system, state)));
        messages.push(new HumanMessage(renderText(node.prompt, state)));
        if (node.schema) {
          const structured = model.withStructuredOutput(node.schema, { name: node.output });
          return { [node.output]: await structured.invoke(messages, config) };
        }
        const reply = await model.invoke(messages, config);
        return { [node.output]: contentText(reply.content) };
      };
    case "agent":
      return async (state, config) => {
        const agent = await deps.agentFor(node.model, node.agentId);
        return { [node.output]: await agent.runAsNode(renderText(node.prompt, state), config) };
      };
    case "decide":
      return async (state, config) => {
        const model = await deps.decisionModelFor(node.model);
        const judged = node.state === undefined ? state : renderValue(node.state, state);
        const result = await model.decide(
          {
            state: decisionState(node.id, judged),
            questions: renderQuestions(node.id, node.questions, state),
          },
          config.signal ? { signal: config.signal } : {},
        );
        return { [node.output]: result.answers };
      };
    case "human":
      return async (state) => {
        const items = node.choices === undefined ? undefined : readPath(state, node.choices);
        if (items !== undefined && !Array.isArray(items)) {
          throw new Error(`Human step ${node.id} takes choices from ${node.choices}, which is not a list.`);
        }
        const request: GraphHumanRequest = {
          type: "graph.human",
          nodeId: node.id,
          prompt: renderText(node.prompt, state),
          ...(items ? { choices: items.map(choiceLabel), multiple: node.multiple === true } : {}),
        };
        const response: unknown = interrupt(request);
        if (!items) return { [node.output]: response };
        // The resume path validated the indexes against the request, so they are in range.
        const { picked, note } = response as GraphChoiceResponse;
        return { [node.output]: { picked: picked.map((index) => items[index]), ...(note ? { note } : {}) } };
      };
  }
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
