/** Runtime-neutral wire types and boundary-validation schemas. */
import { z } from "zod";

/**
 * Increment for breaking wire changes. Additive changes retain the current
 * version so clients can detect incompatibility before decoding responses.
 */
export const PROTOCOL_VERSION = 2 as const;

/**
 * The SDK `Client` and `StreamOrchestrator` require a non-empty assistant
 * identifier. Pizza Bot serves one graph, so this is a fixed protocol constant,
 * not selectable state.
 */
export const ASSISTANT_ID = "pizza-bot" as const;

export interface NormalizedMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  parts: MessagePart[];
  metadata?: Record<string, unknown>;
}

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; toolCallId: string; name: string; args: unknown }
  | {
      type: "tool-result";
      toolCallId: string;
      name: string;
      result: unknown;
      isError?: boolean;
    }
  | {
      type: "file";
      mediaType: string;
      /**
       * Uploaded files use checkpoint-safe `attachment://<id>` references; bytes
       * are resolved only at the model boundary. Foreign HTTP URLs are also valid.
       */
      url: string;
      name?: string;
      attachmentId?: string;
      sizeBytes?: number;
    }
  | { type: "source"; url: string; title?: string };

/**
 * Checkpoints may contain live LangChain-style messages or serialized `kwargs`
 * forms. Consumers narrow this permissive shape when hydrating.
 */
export interface SerializedMessage {
  id?: string | string[];
  getType?: () => string;
  content?: unknown;
  tool_calls?: unknown;
  tool_call_id?: string;
  status?: string;
  additional_kwargs?: Record<string, unknown>;
  kwargs?: Record<string, unknown>;
  [k: string]: unknown;
}

/** State channel the orchestrator's blankTurnMiddleware writes; the web store reads it by this key. */
export const BLANK_TURN_CHANNEL = "blankTurn";

/** Why the orchestrator's turn left the user nothing usable: the output-token limit, or the provider's content filter. */
export type BlankTurnReason = "length" | "content_filter";

/** Tool calls the orchestrator is silently retrying after an output-limit cut-off; empty once a reply is not cut off. */
export const CUT_OFF_TOOL_CALLS_CHANNEL = "cutOffToolCalls";

export interface ThreadStateValues {
  messages?: SerializedMessage[];
  [BLANK_TURN_CHANNEL]?: BlankTurnReason | null;
  [CUT_OFF_TOOL_CALLS_CHANNEL]?: string[];
  [channel: string]: unknown;
}

export const HITL_DECISIONS = ["approve", "edit", "reject", "respond"] as const;
export type HitlDecision = (typeof HITL_DECISIONS)[number];

export interface InterruptAction {
  toolName: string;
  args: unknown;
  allowedDecisions: HitlDecision[];
}

/**
 * Normalizes DeepAgents' batched `actionRequests` shape. A batch resumes
 * atomically, with one decision per action; each action keeps its own tool's
 * review config, and `allowedDecisions` is the first one's.
 */
export function parseInterruptActions(value: unknown): {
  actions: InterruptAction[];
  allowedDecisions: HitlDecision[];
} {
  const v = (value ?? {}) as Record<string, unknown>;
  const rawActions = Array.isArray(v.actionRequests) ? v.actionRequests : [];
  const reviewConfigs = Array.isArray(v.reviewConfigs) ? v.reviewConfigs : [];
  const review = (reviewConfigs[0] ?? {}) as { allowedDecisions?: unknown };
  const fallback = (v.action ?? v) as Record<string, unknown>;

  const allowedDecisions: HitlDecision[] = Array.isArray(review.allowedDecisions)
    ? (review.allowedDecisions as HitlDecision[])
    : Array.isArray(v.allowedDecisions)
      ? (v.allowedDecisions as HitlDecision[])
      : ["approve", "edit", "reject"];
  const byTool = new Map<string, HitlDecision[]>();
  for (const config of reviewConfigs as Array<{ actionName?: unknown; allowedDecisions?: unknown }>) {
    if (typeof config?.actionName === "string" && Array.isArray(config.allowedDecisions)) {
      byTool.set(config.actionName, config.allowedDecisions as HitlDecision[]);
    }
  }
  const action = (toolName: string, args: unknown): InterruptAction => ({
    toolName,
    args,
    allowedDecisions: byTool.get(toolName) ?? allowedDecisions,
  });

  const actions: InterruptAction[] =
    rawActions.length > 0
      ? rawActions.map((a) => {
          const request = (a ?? {}) as { name?: string; args?: unknown };
          return action(String(request.name ?? "unknown"), request.args ?? {});
        })
      : // Also accept a direct single-action interrupt payload.
        [action(String(fallback.name ?? fallback.tool ?? "unknown"), fallback.args ?? fallback.input ?? {})];

  return { actions, allowedDecisions };
}

export interface ResumeCommand {
  interruptId: string;
  decisions: Array<{
    decision: HitlDecision;
    editedArgs?: unknown;
    /** Must match the interrupted tool name for `edit` decisions. */
    editedName?: string;
    message?: string;
  }>;
}

/** Answers a graph `human` node's pause with a free-form value. */
export interface InputResponseCommand {
  interruptId: string;
  response: unknown;
}

/** Payload a graph `human` node interrupts with. */
export interface GraphHumanRequest {
  type: "graph.human";
  nodeId: string;
  prompt: string;
  /** Labels of the items the answer picks from; absent for a free-text answer. */
  choices?: string[];
  multiple?: boolean;
}

/** The response to a human step with choices: indexes into its `choices`, and an optional note. */
export interface GraphChoiceResponse {
  picked: number[];
  note?: string;
}

/**
 * Named codes drive standard recovery actions. The open string branch permits
 * runtime-specific codes without blocking protocol decoding.
 */
export type ErrorCode =
  | "AUTH_EXPIRED"
  | "TIMEOUT"
  | "RATE_LIMIT"
  | "CONTEXT_LENGTH"
  | "MODEL_UNAVAILABLE"
  | "STREAM_ERROR"
  | "GENERAL"
  | (string & {});

export const ERROR_CODES = [
  "AUTH_EXPIRED",
  "TIMEOUT",
  "RATE_LIMIT",
  "CONTEXT_LENGTH",
  "MODEL_UNAVAILABLE",
  "STREAM_ERROR",
  "GENERAL",
] as const;

export const runStatusSchema = z.enum([
  "pending",
  "running",
  "error",
  "success",
  "timeout",
  "interrupted",
  "cancelled",
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

/** Narrow server response schema; boundary validation exposes contract drift. */
export const threadStateWireSchema = z.object({
  values: z.unknown(),
  next: z.array(z.string()),
  checkpoint_id: z.string(),
  thread_id: z.string(),
  created_at: z.string(),
  /** Optional for compatibility with servers that predate durable HITL state. */
  awaiting_input: z.boolean().optional(),
  /** Whether the server has a run in flight; a run cut short by a restart leaves `next` set without one. */
  running: z.boolean().optional(),
  tasks: z
    .array(z.object({ interrupts: z.array(z.object({ id: z.string(), value: z.unknown() })).optional() }))
    .optional(),
});
export type ThreadStateWire = z.infer<typeof threadStateWireSchema>;

export const updateStateWireSchema = z.object({
  checkpoint_id: z.string(),
  thread_id: z.string(),
});
export type UpdateStateWire = z.infer<typeof updateStateWireSchema>;
