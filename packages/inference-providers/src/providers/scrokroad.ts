/** Scrokroad: OpenAI-compatible API for open-weight models; the output limit and tool support come from each model's `scrokroad` object, image input from `architecture`. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";
import { positiveInteger } from "../provider-helpers.js";

export const SCROKROAD_SPEC: OpenAiCompatibleSpec = {
  id: "scrokroad",
  label: "Scrokroad",
  defaultBaseUrl: "https://api.scrokroad.com/v1",
  envPrefix: "SCROKROAD",
  readModel(entry) {
    const facts = readCommonModelFields(entry);
    if (!facts) return undefined;
    const details = entry.scrokroad && typeof entry.scrokroad === "object"
      ? (entry.scrokroad as Record<string, unknown>)
      : {};
    const architecture = entry.architecture && typeof entry.architecture === "object"
      ? (entry.architecture as Record<string, unknown>)
      : {};
    const inputModalities = Array.isArray(architecture.input_modalities) ? architecture.input_modalities : undefined;
    if (typeof details.status === "string" && details.status !== "available") return undefined;
    return {
      ...facts,
      contextWindow: facts.contextWindow ?? positiveInteger(details.context_window),
      maxOutputTokens: facts.maxOutputTokens ?? positiveInteger(details.max_output_tokens),
      supportsTools: facts.supportsTools ?? (typeof details.supports_tools === "boolean" ? details.supports_tools : undefined),
      supportsVision: facts.supportsVision ?? (inputModalities ? inputModalities.includes("image") : undefined),
    };
  },
};

export class ScrokroadLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(SCROKROAD_SPEC, opts);
  }
}
