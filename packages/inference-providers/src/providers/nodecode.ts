/** Nodecode: `/models` also lists an image model and a classifier; tool support and image input come from models.dev. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";

export const NODECODE_SPEC: OpenAiCompatibleSpec = {
  id: "nodecode",
  label: "Nodecode",
  defaultBaseUrl: "https://api.nodecode.ai/v1",
  envPrefix: "NODECODE",
  catalogProvider: "nodecode",
  readModel(entry) {
    if (typeof entry.kind === "string" && entry.kind !== "chat") return undefined;
    // A classifier that takes chat requests but only returns a decision.
    if (entry.id === "nodecode-decide-v1") return undefined;
    return readCommonModelFields(entry);
  },
};

export class NodecodeLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(NODECODE_SPEC, opts);
  }
}
