/** OpenRouter provider backed by the native LangChain `ChatOpenRouter` integration. */
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatGenerationChunk } from "@langchain/core/outputs";
import type {
  DecisionCapability,
  ModelDescriptor,
  ModelProvider,
  ProviderAuthMethod,
  ResolvedProviderConfig,
} from "@pizza-bot/core";
import { positiveInteger, ProviderBuildError } from "../provider-helpers.js";
import {
  enrichModelDescriptors,
  resolveModelsDevCatalog,
  type ModelsDevCatalogLoader,
} from "../models-dev.js";
import { withContextWindow } from "../model-profile.js";
import {
  parseRequestOverrides,
  REQUEST_OVERRIDES_FIELD,
  type RequestOverrides,
} from "../request-overrides.js";
import { withFinishReasonOnMessage } from "../stream-finish-reason.js";
import {
  catalogConnectionError,
  catalogHttpError,
  missingCatalogCredentials,
} from "../catalog-error.js";
import { SystemOneDecisionModel } from "./system-one.js";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_MAX_TOKENS = 8_192;
const DEFAULT_SITE_NAME = "Pizza Bot";
const FETCH_TIMEOUT_MS = 5_000;

interface OpenRouterModel {
  id?: string;
  name?: string;
  context_length?: number;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
  top_provider?: {
    max_completion_tokens?: number | null;
  };
  supported_parameters?: string[];
}

interface OpenRouterModelsResponse {
  data?: OpenRouterModel[];
}

export interface OpenRouterProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  siteUrl?: string;
  siteName?: string;
  models?: ModelDescriptor[];
  fetch?: typeof fetch;
  modelsDev?: ModelsDevCatalogLoader;
  modelsDevFetch?: typeof fetch;
}

const AUTH_SCHEMA: readonly ProviderAuthMethod[] = [
  {
    id: "api-key",
    label: "API key",
    fields: [
      { key: "apiKey", label: "OpenRouter API key", type: "password", required: true },
      {
        key: "maxTokens",
        label: "Output token budget",
        type: "text",
        required: false,
        default: String(DEFAULT_MAX_TOKENS),
      },
      {
        key: "siteUrl",
        label: "App URL",
        type: "text",
        required: false,
      },
      {
        key: "siteName",
        label: "App name",
        type: "text",
        required: false,
        default: DEFAULT_SITE_NAME,
      },
      REQUEST_OVERRIDES_FIELD,
    ],
  },
];

export class OpenRouterLangChainModelProvider implements ModelProvider {
  readonly id = "openrouter";
  readonly label = "OpenRouter";
  readonly authSchema = AUTH_SCHEMA;
  readonly decisions: DecisionCapability = {
    listModels: () => this.listDecisionModels(),
    buildModel: async (modelId) => {
      const apiKey = this.requireApiKey();
      return new SystemOneDecisionModel({
        model: modelId,
        provider: "openrouter",
        endpoint: `${this.baseUrl}/systemone`,
        apiKey,
        headers: this.attributionHeaders(),
        fetch: this.fetchFn,
      });
    },
  };
  private readonly baseUrl: string;
  private readonly models: ModelDescriptor[] | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly modelsDev: ModelsDevCatalogLoader;
  private readonly descriptors = new Map<string, ModelDescriptor>();
  /** All a save without a key falls back to; reusing the last saved key could send it to a new address. */
  private readonly defaultApiKey: string | undefined;
  private apiKey: string | undefined;
  private maxTokens: number;
  private siteUrl: string | undefined;
  private siteName: string;
  private requestOverrides: RequestOverrides | undefined;

  constructor(opts: OpenRouterProviderOptions = {}) {
    this.defaultApiKey = opts.apiKey;
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.maxTokens = positiveInteger(opts.maxTokens) ?? DEFAULT_MAX_TOKENS;
    this.siteUrl = opts.siteUrl?.trim() || undefined;
    this.siteName = opts.siteName?.trim() || DEFAULT_SITE_NAME;
    this.models = opts.models;
    this.fetchFn = opts.fetch ?? fetch;
    this.modelsDev = resolveModelsDevCatalog(opts.modelsDev, opts.modelsDevFetch);
    for (const descriptor of opts.models ?? []) {
      this.descriptors.set(descriptor.id, descriptor);
    }
  }

  configure(cfg: ResolvedProviderConfig): void {
    const requestOverrides = parseRequestOverrides(cfg.values.requestOverrides);
    this.apiKey = cfg.values.apiKey?.trim() || this.defaultApiKey;
    this.maxTokens = positiveInteger(cfg.values.maxTokens) ?? DEFAULT_MAX_TOKENS;
    this.siteUrl = cfg.values.siteUrl?.trim() || undefined;
    this.siteName = cfg.values.siteName?.trim() || DEFAULT_SITE_NAME;
    this.requestOverrides = requestOverrides;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    if (this.models) return this.models;
    const apiKey = this.resolveApiKey();
    if (!apiKey) throw missingCatalogCredentials("OpenRouter");

    try {
      const response = await this.fetchFn(`${this.baseUrl}/models`, {
        headers: this.headers(apiKey),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw catalogHttpError("OpenRouter", response.status);
      const body = (await response.json()) as OpenRouterModelsResponse;
      const discovered = (body.data ?? []).flatMap((model) => {
        if (!model.id || !supportsChat(model)) return [];
        const contextWindow = positiveInteger(model.context_length);
        const maxOutputTokens = positiveInteger(model.top_provider?.max_completion_tokens);
        return [{
          id: model.id,
          provider: "openrouter",
          displayName: `${model.name?.trim() || model.id} (OpenRouter)`,
          ...(contextWindow ? { contextWindow } : {}),
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          ...(model.supported_parameters
            ? { supportsTools: model.supported_parameters.includes("tools") }
            : {}),
          ...(model.architecture?.input_modalities
            ? { supportsVision: model.architecture.input_modalities.includes("image") }
            : {}),
        }];
      });
      const descriptors = await enrichModelDescriptors(
        discovered,
        "openrouter",
        this.modelsDev,
      );
      this.descriptors.clear();
      for (const descriptor of descriptors) {
        this.descriptors.set(descriptor.id, descriptor);
      }
      return descriptors;
    } catch (cause) {
      throw catalogConnectionError("OpenRouter", cause);
    }
  }

  async buildModel(modelId: string): Promise<BaseChatModel> {
    const { ChatOpenRouter } = await import("@langchain/openrouter");
    const apiKey = this.requireApiKey();
    if (!this.descriptors.has(modelId)) {
      await this.listModels().catch(() => []);
    }
    const descriptor = this.descriptors.get(modelId);
    const advertisedMax = descriptor?.maxOutputTokens;
    const maxTokens = Math.min(
      this.maxTokens,
      advertisedMax ?? Number.POSITIVE_INFINITY,
    );

    class ContextAwareChatOpenRouter extends ChatOpenRouter {
      override get profile() {
        return withContextWindow(super.profile, descriptor?.contextWindow);
      }

      override async *_streamResponseChunks(
        messages: BaseMessage[],
        options: this["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun,
      ): AsyncGenerator<ChatGenerationChunk> {
        for await (const chunk of super._streamResponseChunks(messages, options, runManager)) {
          yield withFinishReasonOnMessage(chunk);
        }
      }
    }

    return new ContextAwareChatOpenRouter({
      model: modelId,
      apiKey,
      baseURL: this.baseUrl,
      maxTokens,
      siteName: this.siteName,
      ...(this.siteUrl ? { siteUrl: this.siteUrl } : {}),
      ...(this.requestOverrides ? { modelKwargs: this.requestOverrides } : {}),
    });
  }

  // Decision models are left out of the default listing and must be asked for by output modality.
  private async listDecisionModels(): Promise<ModelDescriptor[]> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) throw missingCatalogCredentials("OpenRouter");
    try {
      const response = await this.fetchFn(`${this.baseUrl}/models?output_modalities=decisions`, {
        headers: this.headers(apiKey),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw catalogHttpError("OpenRouter", response.status);
      const body = (await response.json()) as OpenRouterModelsResponse;
      return (body.data ?? []).flatMap((model): ModelDescriptor[] => {
        if (!model.id || !model.architecture?.output_modalities?.includes("decisions")) return [];
        const contextWindow = positiveInteger(model.context_length);
        return [{
          id: model.id,
          provider: "openrouter",
          displayName: `${model.name?.trim() || model.id} (OpenRouter)`,
          ...(contextWindow ? { contextWindow } : {}),
        }];
      });
    } catch (cause) {
      throw catalogConnectionError("OpenRouter", cause);
    }
  }

  private requireApiKey(): string {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new ProviderBuildError(
        "OpenRouterBuildError",
        "No OpenRouter API key configured (set OPENROUTER_API_KEY).",
        "AUTH_EXPIRED",
      );
    }
    return apiKey;
  }

  private resolveApiKey(): string | undefined {
    return this.apiKey ?? process.env.OPENROUTER_API_KEY;
  }

  private headers(apiKey: string): Record<string, string> {
    return { authorization: `Bearer ${apiKey}`, ...this.attributionHeaders() };
  }

  private attributionHeaders(): Record<string, string> {
    return {
      "x-title": this.siteName,
      ...(this.siteUrl ? { "http-referer": this.siteUrl } : {}),
    };
  }
}

function supportsChat(model: OpenRouterModel): boolean {
  const inputs = model.architecture?.input_modalities;
  const outputs = model.architecture?.output_modalities;
  return (!inputs || inputs.includes("text")) && (!outputs || outputs.includes("text"));
}

