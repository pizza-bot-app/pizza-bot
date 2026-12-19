/** Infer: `/models` also lists video generation models, marked by `relay.kind`; limits come from models.dev. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";

export const INFER_SPEC: OpenAiCompatibleSpec = {
  id: "infer",
  label: "Infer",
  defaultBaseUrl: "https://infer.flow7.org/v1",
  envPrefix: "INFER",
  catalogProvider: "infer",
  readModel(entry) {
    const relay = entry.relay && typeof entry.relay === "object"
      ? entry.relay as Record<string, unknown>
      : undefined;
    if (typeof relay?.kind === "string" && relay.kind.endsWith("_generation")) return undefined;
    return readCommonModelFields(entry);
  },
};

export class InferLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(INFER_SPEC, opts);
  }
}
