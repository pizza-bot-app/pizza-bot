/** Voight: `/models` lists chat models only; tool support is in `supported_parameters` and image input in `architecture`. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";

export const VOIGHT_SPEC: OpenAiCompatibleSpec = {
  id: "voight",
  label: "Voight",
  defaultBaseUrl: "https://gateway.voight.xyz/v1",
  envPrefix: "VOIGHT",
  readModel(entry) {
    const facts = readCommonModelFields(entry);
    if (!facts) return undefined;
    const parameters = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : undefined;
    const architecture = entry.architecture && typeof entry.architecture === "object"
      ? (entry.architecture as Record<string, unknown>)
      : {};
    const inputs = Array.isArray(architecture.input_modalities) ? architecture.input_modalities : undefined;
    return {
      ...facts,
      supportsTools: facts.supportsTools ?? parameters?.includes("tools"),
      supportsVision: facts.supportsVision ?? inputs?.includes("image"),
    };
  },
};

export class VoightLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(VOIGHT_SPEC, opts);
  }
}
