/** Drafts a graph spec from a description, feeding validation errors back to the model until it parses. */
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { GRAPH_ID_PATTERN, parseGraphSpec } from "@pizza-bot/core";
import { parseSkillDraftJson } from "./skill-generator.js";

export interface GraphGeneratorTool {
  ref: string;
  description: string;
  inputSchema?: unknown;
}

export interface GraphGeneratorAgent {
  id: string;
  name: string;
  description: string;
}

/** `id` is the qualified `provider:model` a decide step names. */
export interface GraphGeneratorDecisionModel {
  id: string;
  displayName: string;
}

export interface GraphGeneratorContext {
  tools: readonly GraphGeneratorTool[];
  agents: readonly GraphGeneratorAgent[];
  decisionModels?: readonly GraphGeneratorDecisionModel[];
  /** Ids already on disk, which a new draft must not overwrite. */
  takenIds: ReadonlySet<string>;
}

/** `errors` is empty when `spec` is valid; otherwise it is the last attempt, left for the user to fix. */
export interface GraphDraft {
  spec: Record<string, unknown>;
  errors: string[];
}

export type GraphCompletion = (messages: BaseMessage[]) => Promise<string>;

const MAX_REPAIRS = 2;
const MAX_SCHEMA_CHARS = 2_000;

export function buildGraphGeneratorPrompt(
  tools: readonly GraphGeneratorTool[],
  agents: readonly GraphGeneratorAgent[],
  decisionModels: readonly GraphGeneratorDecisionModel[] = [],
): string {
  const toolList =
    tools.length > 0
      ? tools.map(toolLine).join("\n")
      : '(no tools are connected — do not use "tool" steps; use "agent" steps for work that needs tools)';
  const agentList =
    agents.length > 0
      ? agents.map(({ id, name, description }) => `- ${id} (${name}): ${description}`).join("\n")
      : '(none — omit "agentId" so the step runs the assistant)';
  const decisionModelList =
    decisionModels.length > 0
      ? decisionModels.map(({ id, displayName }) => `- ${id} (${displayName})`).join("\n")
      : '(none — do not use "decide" steps; use an "llm" step with a "schema" instead)';

  return [
    "You design automation graphs for a chat app called Pizza Bot. A graph is a",
    "fixed workflow: steps run along edges, each reading from and writing to one",
    "shared state object. A schedule, a webhook, or the user starts a run with an",
    "`input` object. Given a description of the workflow the user wants, produce a",
    "complete graph spec.",
    "",
    "Return ONLY a single JSON object — no markdown, no prose, no code fences —",
    "with exactly these fields:",
    "",
    '- "id": lowercase letters, digits, - or _ (for example "daily-digest").',
    '- "name": a short, human-friendly name (2–5 words).',
    '- "description": one or two sentences: what the graph does and which `input`',
    "  fields a run expects.",
    '- "input" (optional): declared manual run inputs mapping a key to',
    '  {"type": "string"|"number"|"boolean"|"json", "label"?, "description"?,',
    '  "required"?, "default"?}.',
    '- "output" (optional): the state key holding the graph\'s final result, shown',
    "  when a run finishes.",
    '- "nodes": the steps, described below.',
    '- "edges": an array of {"from": ..., "to": ...}.',
    "",
    "Run input:",
    '- A schedule or webhook starts the run with input {"trigger": {"id", "name",',
    '  "reason", "scheduledAt"}, "prompt": <the trigger\'s text, if set>, "body": <a',
    '  webhook\'s JSON payload, if any>}. A run started by hand gets whatever object',
    "  the user passes.",
    "- Use input fields exactly as the user names them. Otherwise read a scheduled",
    "  workflow's instructions from {{input.prompt}} and a webhook's data from",
    "  {{input.body}} or {{input.body.<field>}}.",
    "",
    "State and templates:",
    '- State starts as {"input": <run input>}. Each step writes one state key, its',
    '  "output"; a "transform" writes each key of its "set" instead.',
    "- Any string in a step's prompt, system, args, or set may hold {{path}}",
    "  placeholders: a dot path into state such as {{input.topic}} or {{summary.title}}.",
    "  A string that is exactly one placeholder passes the value through unchanged (an",
    "  object stays an object); otherwise the value is inserted as text. There are no",
    "  expressions, filters, or functions.",
    '- A tool argument whose schema type is "string" must get text: unless a placeholder',
    '  is known to hold text, put words around it ("Email: {{mail.thread}}", never just',
    '  "{{mail.thread}}").',
    "- Step ids and state keys start with a letter and use only letters, digits, and _.",
    '  None may be "input", "start", "end", or "messages", and no step id may equal a',
    "  state key: name steps after actions (fetch_news) and outputs after values (news).",
    "",
    'Step types. Every step has "id", "type", and optionally a short "label":',
    '- "llm": one model call. "prompt", optional "system", and "output". The reply is',
    '  text. Add "schema" (a JSON Schema with "type": "object") only when a later step',
    "  needs specific fields of the reply; prefer text otherwise.",
    '- "agent": the assistant works on "prompt" with its own tools and judgment and',
    '  writes its report to "output". Set "agentId" to hand the step to one of the',
    "  specialists listed below instead. Use this for open-ended work.",
    '- "tool": calls one tool directly. "tool" is a ref from the list below, "args" an',
    "  object matching that tool's input schema (values may use placeholders), and",
    '  "output" receives the result.',
    '- "human": pauses the run until the user answers "prompt"; the answer goes to',
    '  "output". With "choices" (a state path to an array) the user picks from that',
    '  list, "choiceLabel" (optional template rendered against each choice item,',
    '  e.g. "{{subject}} ({{score}})") formats each option\'s label, and',
    '  "multiple": true lets them pick several. The answer is then',
    '  {"picked": [<chosen items>], "note"?}, even for a single pick, so a later step',
    '  reads "<output>.picked".',
    '- "decide": a decision model answers typed questions with probabilities, faster',
    '  and cheaper than an "llm" step, for routing, triage, and yes/no gates. "model"',
    '  is one of the decision models listed below (required). "state" is a template for',
    '  what to judge, such as "{{input.body}}" (omit it to judge the whole state, or',
    '  the current item inside a "foreach").',
    '  "questions" maps an id (letters, digits, _) to one of:',
    '  {"type": "noul", "instructions": <yes/no question>, "criteria"?: {"true": <what',
    '  yes means>, "false": <what no means>}} → {"noul": <probability of yes>};',
    '  {"type": "choice", "instructions", "criteria": {<label>: <description or null>}}',
    '  with 2+ labels → {"choice": <label>, "probabilities": {<label>: p}, "confidence"};',
    '  {"type": "score", "instructions", "criteria": [<2–10 levels, lowest first>]} →',
    '  {"score": <weighted level index>, "confidence"}. "output" receives the answers',
    '  keyed by question id, so a branch can test {"path": "<output>.<id>.noul", "op":',
    '  "gte", "value": 0.8} or "<output>.<id>.choice". Write the full judgment in',
    "  instructions, and add an \"other\" label when the choices may not cover every input.",
    '- "foreach": runs one step per item in a list in state and stores results in item',
    '  order. "items" is a path to a list, "as" names the current item in templates',
    '  (must not collide with a state key), "do" is a single tool, llm, agent, decide,',
    '  or transform step without "id" or "output", and "output" receives the list.',
    '  Optional: "attach" (a key name other than "error") merges each result directly',
    '  onto object items as {...item, [attach]: value} instead of {item, value} (useful',
    '  when chaining foreach steps), "maxItems" (default 50), "concurrency" (default 4),',
    '  and "onError": "fail" (default) or "collect".',
    '- "partition": splits a list in state into named buckets without a model call.',
    '  "items" is a path to a list, "as" names the current item, "buckets" is an ordered',
    '  array of {"name", "when"} checked in order (first match wins), optional "default"',
    '  names a bucket for unmatched items, and "output" receives {<name>: [...]}.',
    '- "join": waits for parallel paths leading to it, then continues once. Writes no',
    '  output. Required whenever parallel paths from a fork meet again.',
    '- "transform": "set" maps state keys to values (placeholders allowed), to copy or',
    "  reshape values without a model call.",
    '- "branch": routes the run. "cases" is [{"when", "to"}], checked in order, and',
    '  "default" is where the run goes when none matches. "when" (in both branch and',
    '  partition) is {"path", "op", "value"} or an array of conditions that must all',
    '  match (AND). "to" and "default" name a step id or "end". ops: eq, neq, gt, gte,',
    '  lt, lte, contains (substring or array member), and exists, truthy, empty (these',
    '  take no value). A branch writes no state and never appears as an edge\'s "from".',
    "",
    "Edges:",
    '- {"from": "start", "to": <first step>} begins the run; route to "end" to finish.',
    "- Every step except a branch needs an outgoing edge, and every step must be",
    "  reachable from start. A loop must pass through a branch so it can exit.",
    '- Parallel paths that meet again MUST meet at a "join" step.',
    "- Keep the graph as small as the workflow allows, usually 2–8 steps.",
    "",
    'Available tools (for "tool" steps):',
    toolList,
    "",
    'Available specialists (for an "agent" step\'s "agentId"):',
    agentList,
    "",
    'Available decision models (for a "decide" step\'s "model"):',
    decisionModelList,
    "",
    "Use only those tool refs, specialist ids, and decision models. Output must be valid JSON",
    "parseable by JSON.parse.",
  ].join("\n");
}

function toolLine({ ref, description, inputSchema }: GraphGeneratorTool): string {
  const line = `- ${ref}: ${description}`;
  if (inputSchema === undefined) return line;
  const schema = JSON.stringify(inputSchema);
  return schema.length <= MAX_SCHEMA_CHARS
    ? `${line}\n  input schema: ${schema}`
    : `${line}\n  (input schema too large to list; infer args from the description)`;
}

export function buildGraphRepairPrompt(errors: readonly string[]): string {
  return [
    "That graph spec is invalid:",
    ...errors.map((error) => `- ${error}`),
    "",
    "Return the complete corrected graph spec as a single JSON object, following",
    "the same rules.",
  ].join("\n");
}

/** Gives the draft a usable id that no saved graph has, and a name. */
export function normalizeGraphDraft(
  raw: Record<string, unknown>,
  takenIds: ReadonlySet<string>,
): Record<string, unknown> {
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "New Graph";
  const proposed = typeof raw.id === "string" && GRAPH_ID_PATTERN.test(raw.id) ? raw.id : slugifyId(name);
  return { ...raw, id: uniqueId(proposed, takenIds), name };
}

/** Errors a run would hit that the spec schema cannot see: missing tools, specialists, or decision models, and list paths that name a whole pick. */
export function graphReferenceErrors(
  spec: Record<string, unknown>,
  context: Pick<GraphGeneratorContext, "tools" | "agents" | "decisionModels">,
): string[] {
  if (!Array.isArray(spec.nodes)) return [];
  const tools = new Set(context.tools.map(({ ref }) => ref));
  const agents = new Set(context.agents.map(({ id }) => id));
  const decisionModels = new Set((context.decisionModels ?? []).map(({ id }) => id));
  const nodes = spec.nodes as Array<Record<string, unknown>>;
  const picks = pickOutputs(nodes);
  const errors: string[] = [];
  const checkStep = (nodeId: string, step: Record<string, unknown> | undefined) => {
    if (!step) return;
    if (step.type === "tool" && typeof step.tool === "string" && !tools.has(step.tool)) {
      errors.push(`node "${nodeId}" uses tool "${step.tool}", which is not in the available tools`);
    }
    if (step.type === "agent" && typeof step.agentId === "string" && !agents.has(step.agentId)) {
      errors.push(`node "${nodeId}" uses specialist "${step.agentId}", which is not available`);
    }
    if (step.type === "decide" && typeof step.model === "string" && !decisionModels.has(step.model)) {
      errors.push(`node "${nodeId}" uses decision model "${step.model}", which is not available`);
    }
  };
  for (const node of nodes) {
    const nodeId = String(node?.id);
    checkStep(nodeId, node);
    const field = node?.type === "human" ? "choices" : "items";
    const path = node?.[field];
    if (typeof path === "string" && picks.has(path)) {
      errors.push(
        `node "${nodeId}" reads "${field}" from "${path}", which holds {"picked": [...]}; use "${path}.picked"`,
      );
    }
    if (node?.type === "foreach" && node.do && typeof node.do === "object") {
      checkStep(nodeId, node.do as Record<string, unknown>);
    }
  }
  return errors;
}

/** State keys that only ever hold a pick; a key another step also writes may be a list. */
function pickOutputs(nodes: ReadonlyArray<Record<string, unknown>>): Set<string> {
  const picks = new Set<string>();
  const others = new Set<string>();
  for (const node of nodes) {
    if (typeof node?.output === "string") {
      (node.type === "human" && node.choices !== undefined ? picks : others).add(node.output);
    }
    if (node?.type === "transform" && node.set && typeof node.set === "object") {
      for (const key of Object.keys(node.set)) others.add(key);
    }
  }
  return new Set([...picks].filter((key) => !others.has(key)));
}

export async function generateGraphDraft(
  complete: GraphCompletion,
  prompt: string,
  context: GraphGeneratorContext,
): Promise<GraphDraft> {
  const messages: BaseMessage[] = [
    new SystemMessage(buildGraphGeneratorPrompt(context.tools, context.agents, context.decisionModels)),
    new HumanMessage(prompt),
  ];
  let draft: GraphDraft | undefined;
  for (let attempt = 0; attempt <= MAX_REPAIRS; attempt++) {
    const reply = await complete(messages);
    let errors: string[];
    try {
      const normalized = normalizeGraphDraft(parseSkillDraftJson(reply), context.takenIds);
      const parsed = parseGraphSpec(normalized);
      const spec = parsed.ok ? parsed.spec : normalized;
      errors = parsed.ok ? graphReferenceErrors(spec, context) : parsed.errors;
      draft = { spec, errors };
    } catch {
      errors = ["the reply did not contain a JSON object"];
    }
    if (draft && draft.errors.length === 0) return draft;
    messages.push(new AIMessage(reply), new HumanMessage(buildGraphRepairPrompt(errors)));
  }
  if (!draft) throw new Error("model reply did not contain a JSON object");
  return draft;
}

function slugifyId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  return slug || "graph";
}

function uniqueId(id: string, takenIds: ReadonlySet<string>): string {
  if (!takenIds.has(id)) return id;
  for (let n = 2; ; n++) {
    const candidate = `${id.slice(0, 60)}-${n}`;
    if (!takenIds.has(candidate)) return candidate;
  }
}
