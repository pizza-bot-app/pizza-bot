/** HaryAI: `/models` also lists image, video and audio models; each entry's `model_type`, `contextTokens` and `readsImages` say which and what it can do. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";
import { positiveInteger } from "../provider-helpers.js";

export const HARYAI_SPEC: OpenAiCompatibleSpec = {
  id: "haryai",
  label: "HaryAI",
  defaultBaseUrl: "https://api.haryai.com/v1",
  envPrefix: "HARYAI",
  readModel(entry) {
    const facts = readCommonModelFields(entry);
    if (!facts) return undefined;
    // Older aliases carry no model_type; they are chat models.
    if (typeof entry.model_type === "string" && entry.model_type !== "text") return undefined;
    return {
      ...facts,
      contextWindow: facts.contextWindow ?? positiveInteger(entry.contextTokens),
      supportsVision: facts.supportsVision ?? (typeof entry.readsImages === "boolean" ? entry.readsImages : undefined),
    };
  },
};

export class HaryAiLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(HARYAI_SPEC, opts);
  }
}
