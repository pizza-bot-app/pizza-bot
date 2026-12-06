/** Bedrock model configuration helpers. */
import type { ModelDescriptor, ReasoningControl } from "@pizza-bot/core";
import type { ModelsDevCatalogLoader } from "../../models-dev.js";

export function resolveRegion(explicit?: string): string {
  return explicit ?? process.env.AWS_REGION ?? "us-west-2";
}

/**
 * @langchain/aws defaults to 4096 output tokens, which adaptive thinking can
 * exhaust before producing visible content. Keep 8192 unless explicitly set.
 */
export function resolveMaxTokens(explicit?: number): number {
  if (typeof explicit === "number" && explicit > 0) return explicit;
  const env = Number(process.env.PIZZA_MAX_TOKENS);
  return Number.isFinite(env) && env > 0 ? env : 8192;
}

/**
 * Bedrock returns only an opaque signature for reasoning unless the request asks
 * for summaries, and each vendor names that field differently.
 */
const ANTHROPIC_REASONING_FIELDS = {
  reasoning_config: { type: "adaptive", display: "summarized" },
} as const;
const ERGO_REASONING_FIELDS = { reasoning: { summary: "auto" } } as const;

/**
 * Request fields that surface reasoning summaries. Only effort-controlled models
 * qualify: budget-only Claude models reject adaptive reasoning with a
 * ValidationException. Without catalog data, Claude 4.6+ and Ergo are assumed
 * effort-controlled.
 */
export function reasoningRequestFields(
  modelId: string,
  controls: readonly ReasoningControl[] | undefined,
): typeof ANTHROPIC_REASONING_FIELDS | typeof ERGO_REASONING_FIELDS | undefined {
  const id = modelId.toLowerCase();
  const effort = controls
    ? controls.includes("effort")
    : /claude-[a-z]+-(4-[6-9]|[5-9])(?!\d)|amazon\.ergo-/.test(id);
  if (!effort) return undefined;
  if (/(^|\.)anthropic\.claude-/.test(id)) return ANTHROPIC_REASONING_FIELDS;
  if (/(^|\.)amazon\.ergo-/.test(id)) return ERGO_REASONING_FIELDS;
  return undefined;
}

export type BedrockToolChoiceValue = "auto" | "any" | "tool";

/**
 * @langchain/aws infers auto/any/tool for every Claude 5 id, but Claude 5.5
 * models accept only `auto`; earlier Claude families accept all three. Remove
 * when the SDK matcher distinguishes 5.5.
 */
export function supportedToolChoiceValues(modelId: string): BedrockToolChoiceValue[] | undefined {
  if (/claude-[a-z]+-5-5/.test(modelId)) return ["auto"];
  return modelId.includes("claude") ? ["auto", "any", "tool"] : undefined;
}

/** Translate AWS error fields to the provider-neutral recovery taxonomy. */
export function translateBedrockError(err: unknown): "AUTH_EXPIRED" | "RATE_LIMIT" | undefined {
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.name, err.message);
  else if (typeof err === "string") parts.push(err);
  else if (err && typeof err === "object") {
    const o = err as { name?: unknown; message?: unknown; Code?: unknown; __type?: unknown };
    for (const v of [o.name, o.Code, o.__type, o.message]) if (typeof v === "string") parts.push(v);
  }
  const m = parts.join(" ").toLowerCase();
  if (
    m.includes("expiredtoken") ||
    m.includes("security token") ||
    m.includes("unrecognizedclient") ||
    m.includes("accessdenied") ||
    m.includes("credential") ||
    m.includes("could not load credentials")
  ) {
    return "AUTH_EXPIRED";
  }
  if (m.includes("throttl") || m.includes("too many requests")) return "RATE_LIMIT";
  return undefined;
}

export interface BedrockProviderOptions {
  region?: string;
  models?: ModelDescriptor[];
  maxTokens?: number;
  profile?: string;
  /** Defaults to reading the AWS shared config file. */
  discoverProfiles?: () => Promise<string[]>;
  client?: { send(command: unknown): Promise<unknown> };
  fetch?: typeof fetch;
  modelsDev?: ModelsDevCatalogLoader;
  modelsDevFetch?: typeof fetch;
}
