/** Morse: private OpenAI-compatible API; context and output limits come from the model's `tiers`. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";
import { positiveInteger } from "../provider-helpers.js";

/** The largest value of `field` across the entry's `tiers`, if any tier reports one. */
function largestTierValue(tiers: unknown, field: "context_tokens" | "max_output_tokens"): number | undefined {
  if (!Array.isArray(tiers)) return undefined;
  let largest: number | undefined;
  for (const tier of tiers) {
    if (!tier || typeof tier !== "object") continue;
    const value = positiveInteger((tier as Record<string, unknown>)[field]);
    if (value !== undefined && (largest === undefined || value > largest)) largest = value;
  }
  return largest;
}

export const MORSE_SPEC: OpenAiCompatibleSpec = {
  id: "morse",
  label: "Morse",
  defaultBaseUrl: "https://inference.trymorse.ai/v1",
  envPrefix: "MORSE",
  readModel(entry) {
    const facts = readCommonModelFields(entry);
    if (!facts) return undefined;
    if (typeof entry.type === "string" && entry.type !== "chat") return undefined;
    const supportedParameters = Array.isArray(entry.supported_parameters)
      ? entry.supported_parameters
      : undefined;
    const inputModalities = Array.isArray(entry.input_modalities) ? entry.input_modalities : undefined;
    return {
      ...facts,
      contextWindow: facts.contextWindow ?? largestTierValue(entry.tiers, "context_tokens"),
      maxOutputTokens: facts.maxOutputTokens ?? largestTierValue(entry.tiers, "max_output_tokens"),
      supportsTools: facts.supportsTools ?? (supportedParameters ? supportedParameters.includes("tools") : undefined),
      supportsVision: facts.supportsVision ?? (inputModalities ? inputModalities.includes("image") : undefined),
    };
  },
};

export class MorseLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(MORSE_SPEC, opts);
  }
}
