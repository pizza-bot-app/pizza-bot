/** AI API: `/models` also lists image, video, audio and embedding models, marked by `type`; a text model's `features` say whether it takes tools and images. */
import {
  OpenAiCompatibleProvider,
  readCommonModelFields,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";

export const AIAPI_NETWORK_SPEC: OpenAiCompatibleSpec = {
  id: "wagent-aiapi-network",
  label: "AI API (aiapi.network)",
  defaultBaseUrl: "https://api.aiapi.network/v1",
  envPrefix: "AIAPI_NETWORK",
  readModel(entry) {
    const facts = readCommonModelFields(entry);
    if (!facts || entry.type !== "text") return undefined;
    // Aliases that pick a model per request carry no feature list, so theirs stay unknown.
    const features = Array.isArray(entry.features) ? entry.features : undefined;
    return {
      ...facts,
      label: "aiapi.network",
      supportsTools: features?.includes("tools"),
      supportsVision: features?.includes("vision"),
    };
  },
};

export class AiApiNetworkLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(AIAPI_NETWORK_SPEC, opts);
  }
}
