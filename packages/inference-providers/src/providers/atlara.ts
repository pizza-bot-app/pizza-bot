/** Atlara: `/models` lists the key's model ids; limits and capabilities come from the public `/model-catalogue`. */
import {
  OpenAiCompatibleProvider,
  type CompatibleModelFacts,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
  type RawModelEntry,
} from "./openai-compatible.js";
import { positiveInteger } from "../provider-helpers.js";

/** Facts for one model id from its `/model-catalogue` row, or undefined if it cannot chat (images, embeddings, audio). */
function readCatalogueRow(id: string, row: RawModelEntry | undefined): CompatibleModelFacts | undefined {
  const capabilities = Array.isArray(row?.capabilities) ? row.capabilities : undefined;
  if (!capabilities) return { id };
  if (!capabilities.includes("chat")) return undefined;
  return {
    id,
    contextWindow: positiveInteger(row?.context_window),
    supportsTools: capabilities.includes("tool_use"),
    supportsVision: capabilities.includes("vision"),
  };
}

export const ATLARA_SPEC: OpenAiCompatibleSpec = {
  id: "atlara",
  label: "Atlara",
  defaultBaseUrl: "https://api.atlara.ai/v1",
  envPrefix: "ATLARA",
  async discoverModels(fetchListing) {
    const [models, catalogue] = await Promise.all([
      fetchListing("/models"),
      fetchListing("/model-catalogue").catch(() => []),
    ]);
    const rows = new Map<string, RawModelEntry>();
    for (const row of catalogue) {
      if (typeof row.model_id === "string") rows.set(row.model_id, row);
    }
    return models.flatMap((entry) => {
      const facts = typeof entry.id === "string" && entry.id
        ? readCatalogueRow(entry.id, rows.get(entry.id))
        : undefined;
      return facts ? [facts] : [];
    });
  },
};

export class AtlaraLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(ATLARA_SPEC, opts);
  }
}
