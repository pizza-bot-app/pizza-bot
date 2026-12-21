/** Hopscotch: `/models` lists `provider/model` ids; limits, endpoints and capabilities are under each entry's `uniblock` object. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";
import { positiveInteger } from "../provider-helpers.js";

/** `"yes"` and `"no"` are known; `"unknown"` (or anything else) leaves the fact unset. */
function capability(value: unknown): boolean | undefined {
  return value === "yes" ? true : value === "no" ? false : undefined;
}

export const HOPSCOTCH_SPEC: OpenAiCompatibleSpec = {
  id: "hopscotch",
  label: "Hopscotch",
  defaultBaseUrl: "https://api.hopscotchlabs.ai/v1",
  envPrefix: "HOPSCOTCH",
  readModel(entry) {
    const facts = readCommonModelFields(entry);
    if (!facts) return undefined;
    const details = entry.uniblock && typeof entry.uniblock === "object"
      ? (entry.uniblock as Record<string, unknown>)
      : undefined;
    if (!details) return facts;
    // Embedding, image, audio and video models have no chat completions endpoint.
    const endpoints = Array.isArray(details.endpoint_families) ? details.endpoint_families : undefined;
    if (endpoints && !endpoints.includes("chat_completions")) return undefined;
    const capabilities = details.capabilities && typeof details.capabilities === "object"
      ? (details.capabilities as Record<string, unknown>)
      : {};
    return {
      ...facts,
      contextWindow: facts.contextWindow ?? positiveInteger(details.context_window_tokens),
      maxOutputTokens: facts.maxOutputTokens ?? positiveInteger(details.max_output_tokens),
      supportsTools: facts.supportsTools ?? capability(capabilities.tools),
      supportsVision: facts.supportsVision ?? capability(capabilities.vision),
    };
  },
};

export class HopscotchLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(HOPSCOTCH_SPEC, opts);
  }
}
