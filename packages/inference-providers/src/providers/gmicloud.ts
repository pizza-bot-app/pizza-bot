/** GMI Cloud: `/models` lists model ids; limits and capabilities are filled from the models.dev `gmicloud` entry. */
import {
  OpenAiCompatibleProvider,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
} from "./openai-compatible.js";

export const GMICLOUD_SPEC: OpenAiCompatibleSpec = {
  id: "gmicloud",
  label: "GMI Cloud",
  defaultBaseUrl: "https://api.gmi-serving.com/v1",
  envPrefix: "GMICLOUD",
  catalogProvider: "gmicloud",
};

export class GmiCloudLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(GMICLOUD_SPEC, opts);
  }
}
