/** System One decision client: one wire shape (`state` + `questions` keyed by id) for llama.cpp, Ollama and OpenRouter. */
import { BaseDecisionModel, parseClassifierResponse } from "@langchain/core/decisions";
import type { ClassifierResponse, Question, State } from "@langchain/core/decisions";
import { isBaseMessage, type BaseMessage } from "@langchain/core/messages";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { DecisionModel, DecisionRequest, DecisionResult } from "@pizza-bot/core";

export interface SystemOneDecisionModelFields {
  model: string;
  /** Provider id reported to tracing as `ls_provider`. */
  provider: string;
  /** Full URL of the `/systemone` endpoint. */
  endpoint: string;
  apiKey?: string;
  /** Sent with every request, such as OpenRouter's app attribution. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

export class SystemOneDecisionError extends Error {
  constructor(message: string, readonly status: number, readonly code?: "AUTH_EXPIRED") {
    super(message);
    this.name = "SystemOneDecisionError";
  }
}

interface SystemOneResponse {
  model?: unknown;
  answers?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
  /** OpenAI-style servers send `{ message }`; Ollama sends a bare string. */
  error?: { message?: unknown } | string;
}

export class SystemOneDecisionModel extends BaseDecisionModel implements DecisionModel {
  lc_namespace = ["pizza_bot", "decisions", "system_one"];
  private readonly provider: string;
  private readonly endpoint: string;
  private readonly apiKey: string | undefined;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(fields: SystemOneDecisionModelFields) {
    super({ model: fields.model });
    this.provider = fields.provider;
    this.endpoint = fields.endpoint;
    this.apiKey = fields.apiKey;
    this.headers = fields.headers ?? {};
    this.fetchFn = fields.fetch ?? fetch;
  }

  get _provider(): string {
    return this.provider;
  }

  async decide(request: DecisionRequest, options: { signal?: AbortSignal } = {}): Promise<DecisionResult> {
    const response = await this.invoke(request, options.signal ? { signal: options.signal } : {});
    return { model: response.model, answers: { ...response.answers } };
  }

  async _classify(
    state: State,
    questions: Record<string, Question>,
    config?: Partial<RunnableConfig>,
  ): Promise<ClassifierResponse> {
    const response = await this.fetchFn(this.endpoint, {
      method: "POST",
      headers: {
        ...this.headers,
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, state: toWireState(state), questions }),
      ...(config?.signal ? { signal: config.signal } : {}),
    });
    // Proxies answer errors in plain text, and HTTP/2 carries no status text to fall back on.
    const text = await response.text();
    const body = parseBody(text);
    if (!response.ok) {
      const detail = errorDetail(body.error) ?? (text.trim() || response.statusText);
      throw new SystemOneDecisionError(
        `Decision request to ${this.provider} failed (${response.status}): ${detail}`,
        response.status,
        response.status === 401 || response.status === 403 ? "AUTH_EXPIRED" : undefined,
      );
    }
    const inputTokens = nonNegative(body.usage?.input_tokens);
    const outputTokens = nonNegative(body.usage?.output_tokens);
    return parseClassifierResponse({
      model: typeof body.model === "string" ? body.model : this.model,
      answers: (body.answers ?? {}) as Record<string, unknown>,
      ...(inputTokens !== undefined && outputTokens !== undefined
        ? {
            usage_metadata: {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
            },
          }
        : {}),
    });
  }
}

/** True for a `/models` entry that only answers decision requests and must stay out of chat listings. */
export function servesDecisions(entry: Record<string, unknown>): boolean {
  const architecture = entry.architecture as { output_modalities?: unknown } | undefined;
  const outputs = architecture?.output_modalities;
  return Array.isArray(outputs) && outputs.includes("decisions");
}

const WIRE_ROLES: Record<string, string> = { human: "user", ai: "assistant", system: "system", tool: "tool" };

// JSON.stringify emits a BaseMessage in LangChain's serialized constructor form; servers expect `{role, content}`.
function toWireState(value: unknown): unknown {
  if (isBaseMessage(value)) return messageToWire(value);
  if (Array.isArray(value)) return value.map(toWireState);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toWireState(entry)]));
  }
  return value;
}

// Other objects (a Date) serialize through their own toJSON.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function parseBody(text: string): SystemOneResponse {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as SystemOneResponse) : {};
  } catch {
    return {};
  }
}

function messageToWire(message: BaseMessage): { role: string; content: unknown } {
  return { role: WIRE_ROLES[message.getType()] ?? "user", content: message.content };
}

function errorDetail(error: SystemOneResponse["error"]): string | undefined {
  if (typeof error === "string") return error;
  return typeof error?.message === "string" ? error.message : undefined;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
