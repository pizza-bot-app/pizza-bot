/** llama.cpp's `llama-server`, and llama.app (a GUI over it): chat over `/v1`, decisions over `/v1/systemone`. */
import {
  OpenAiCompatibleProvider,
  type CompatibleModelFacts,
  type OpenAiCompatibleProviderOptions,
  type OpenAiCompatibleSpec,
  type RawModelEntry,
} from "./openai-compatible.js";
import { positiveInteger } from "../provider-helpers.js";

function readLlamaServerModel(entry: RawModelEntry): CompatibleModelFacts | undefined {
  if (typeof entry.id !== "string" || !entry.id) return undefined;
  const meta = (entry.meta ?? {}) as { n_ctx?: unknown; n_ctx_train?: unknown };
  const inputs = (entry.architecture as { input_modalities?: unknown } | undefined)?.input_modalities;
  return {
    id: entry.id,
    contextWindow: positiveInteger(meta.n_ctx ?? meta.n_ctx_train),
    supportsVision: Array.isArray(inputs) ? inputs.includes("image") : undefined,
  };
}

const LLAMA_SERVER = {
  keyOptional: true,
  readModel: readLlamaServerModel,
  decisionsPath: "/systemone",
} satisfies Partial<OpenAiCompatibleSpec>;

export const LLAMACPP_SPEC: OpenAiCompatibleSpec = {
  ...LLAMA_SERVER,
  id: "llamacpp",
  label: "llama.cpp",
  defaultBaseUrl: "http://localhost:8080/v1",
  envPrefix: "LLAMACPP",
};

export const LLAMA_APP_SPEC: OpenAiCompatibleSpec = {
  ...LLAMA_SERVER,
  id: "llama-app",
  label: "llama.app",
  defaultBaseUrl: "http://127.0.0.1:9931/v1",
  envPrefix: "LLAMA_APP",
};

export class LlamaCppLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(LLAMACPP_SPEC, opts);
  }
}

export class LlamaAppLangChainModelProvider extends OpenAiCompatibleProvider {
  constructor(opts: OpenAiCompatibleProviderOptions = {}) {
    super(LLAMA_APP_SPEC, opts);
  }
}
