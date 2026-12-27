/** bf16.ai: `/models` lists chat models and `bf16/auto*` smart routers; nested `bf16` and OpenRouter-style fields fill gaps when top-level fields are omitted. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";
import { positiveInteger } from "../provider-helpers.js";

export const BF16_SPEC: OpenAiCompatibleSpec = {
  id: "bf16",
  label: "bf16.ai",
  defaultBaseUrl: "https://api.bf16.ai/v1",
  envPrefix: "BF16",
  readModel(entry) {
    const facts = readCommonModelFields(entry);
    if (!facts) return undefined;
    const details = entry.bf16 && typeof entry.bf16 === "object" && !Array.isArray(entry.bf16)
      ? (entry.bf16 as Record<string, unknown>)
      : undefined;
    if (typeof details?.status === "string" && details.status !== "active") return undefined;
    const outputModalities = Array.isArray(entry.output_modalities)
      ? entry.output_modalities
      : undefined;
    if (outputModalities && !outputModalities.includes("text")) return undefined;
    const inputModalities = Array.isArray(entry.input_modalities)
      ? entry.input_modalities
      : undefined;
    const supportedParameters = Array.isArray(entry.supported_parameters)
      ? entry.supported_parameters
      : undefined;
    return {
      ...facts,
      contextWindow: facts.contextWindow ?? positiveInteger(details?.context_window),
      maxOutputTokens: facts.maxOutputTokens ?? positiveInteger(details?.max_output_tokens),
      supportsTools:
        facts.supportsTools ??
        (typeof details?.supports_tools === "boolean"
          ? details.supports_tools
          : supportedParameters
            ? supportedParameters.includes("tools")
            : undefined),
      supportsVision:
        facts.supportsVision ??
        (typeof details?.supports_vision === "boolean"
          ? details.supports_vision
          : inputModalities
            ? inputModalities.includes("image")
            : undefined),
    };
  },
};

export class Bf16LangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(BF16_SPEC, opts);
  }
}
