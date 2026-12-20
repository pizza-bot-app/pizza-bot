/** OpenAI provider backed by lazy-loaded `ChatOpenAI`. */
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { ContextOverflowError } from "@langchain/core/errors";
import type { ChatGenerationChunk, ChatResult } from "@langchain/core/outputs";
import type { ChatModelStreamEvent } from "@langchain/core/language_models/event";
import type { ChatOpenAIFields } from "@langchain/openai";
import {
  classifyError,
  type DecisionCapability,
  type ModelProvider,
  type ModelDescriptor,
  type ResolvedProviderConfig,
  type ProviderAuthMethod,
} from "@pizza-bot/core";
import {
  enrichModelDescriptors,
  resolveModelsDevCatalog,
  type ModelsDevCatalogLoader,
} from "../models-dev.js";
import { withContextWindow } from "../model-profile.js";
import {
  catalogConnectionError,
  catalogHttpError,
  missingCatalogCredentials,
} from "../catalog-error.js";
import { normalizeMultimodalToolResultsForOpenAiResponses } from "./openai-multimodal-fix.js";
import { OpenAiDecisionModel } from "./openai-decisions.js";
import {
  parseRequestOverrides,
  REQUEST_OVERRIDES_FIELD,
  type RequestOverrides,
} from "../request-overrides.js";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
// The Decisions API has no listing endpoint and serves one model.
const DECISION_MODELS = ["gpt-6-luna"] as const;
// The `openai` SDK refuses to construct a client without a credential, so an
// OpenAI-compatible endpoint that authenticates nobody still needs a bearer token.
const KEYLESS_API_KEY = "none";
const FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_TOKENS = 8_192;

export type OpenAiApiMode = "auto" | "responses" | "chat-completions";

interface OpenAiModelsResponse {
  data?: Array<{ id?: string }>;
}

/** Translate OpenAI status and message fields to the recovery taxonomy. */
export function translateOpenAIError(err: unknown): "AUTH_EXPIRED" | "RATE_LIMIT" | undefined {
  const status = statusOf(err);
  if (status === 401 || status === 403) return "AUTH_EXPIRED";
  if (status === 429) return "RATE_LIMIT";
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.name, err.message);
  else if (typeof err === "string") parts.push(err);
  const m = parts.join(" ").toLowerCase();
  if (
    m.includes("incorrect api key") ||
    m.includes("invalid api key") ||
    m.includes("authentication") ||
    m.includes("unauthorized")
  ) {
    return "AUTH_EXPIRED";
  }
  if (m.includes("rate limit") || m.includes("too many requests")) return "RATE_LIMIT";
  return undefined;
}

function statusOf(err: unknown): number | undefined {
  if (err && typeof err === "object") {
    const s = (err as { status?: unknown }).status;
    if (typeof s === "number") return s;
  }
  return undefined;
}

export interface OpenAiProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  models?: ModelDescriptor[];
  fetch?: typeof fetch;
  modelsDev?: ModelsDevCatalogLoader;
  modelsDevFetch?: typeof fetch;
  catalogProvider?: string;
  maxTokens?: number;
  apiMode?: OpenAiApiMode;
}

class OpenAiBuildError extends Error {
  constructor(
    message: string,
    readonly code: "AUTH_EXPIRED" | "RATE_LIMIT",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "OpenAiBuildError";
  }
}

const AUTH_SCHEMA: readonly ProviderAuthMethod[] = [
  {
    id: "api-key",
    label: "API key",
    fields: [
      { key: "apiKey", label: "API key", type: "password", required: false },
      { key: "baseUrl", label: "Base URL", type: "text", required: false },
      {
        key: "apiMode",
        label: "API",
        type: "select",
        required: false,
        default: "auto",
        options: [
          { value: "auto", label: "Automatic" },
          { value: "responses", label: "Responses" },
          { value: "chat-completions", label: "Chat Completions" },
        ],
      },
      {
        key: "maxTokens",
        label: "Output token budget",
        type: "text",
        required: false,
        default: String(DEFAULT_MAX_TOKENS),
      },
      {
        key: "catalogProvider",
        label: "models.dev provider",
        type: "text",
        required: false,
      },
      REQUEST_OVERRIDES_FIELD,
    ],
  },
];

export class OpenAiLangChainModelProvider implements ModelProvider {
  readonly id = "openai";
  readonly label = "OpenAI";
  readonly authSchema = AUTH_SCHEMA;
  readonly decisions: DecisionCapability = {
    listModels: async () => {
      if (!this.resolvedApiKey()) throw missingCatalogCredentials("OpenAI");
      // Another host is an OpenAI-compatible gateway, which is not assumed to serve /decisions.
      const baseUrl = this.resolvedBaseUrl() ?? DEFAULT_BASE_URL;
      if (inferCatalogProvider(baseUrl) !== "openai") return [];
      return DECISION_MODELS.map((id) => ({ id, provider: "openai", displayName: `${id} (OpenAI)` }));
    },
    buildModel: async (modelId) => {
      const apiKey = this.resolvedApiKey();
      if (!apiKey) {
        throw new OpenAiBuildError("No OpenAI API key configured (set OPENAI_API_KEY).", "AUTH_EXPIRED");
      }
      const { OpenAIDecisions } = await import("@langchain/openai");
      const baseURL = this.resolvedBaseUrl();
      return new OpenAiDecisionModel(new OpenAIDecisions({
        model: modelId,
        apiKey,
        configuration: { fetch: this.fetchFn, ...(baseURL ? { baseURL } : {}) },
      }));
    },
  };
  private readonly models: ModelDescriptor[] | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly modelsDev: ModelsDevCatalogLoader;
  private readonly learnedMaxTokens = new Map<string, number>();
  private readonly descriptors = new Map<string, ModelDescriptor>();
  private apiKey: string | undefined;
  private baseUrl: string | undefined;
  private maxTokens: number;
  private catalogProvider: string | undefined;
  private apiMode: OpenAiApiMode;
  private requestOverrides: RequestOverrides | undefined;

  constructor(opts: OpenAiProviderOptions = {}) {
    this.models = opts.models;
    this.fetchFn = opts.fetch ?? fetch;
    this.modelsDev = resolveModelsDevCatalog(opts.modelsDev, opts.modelsDevFetch);
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl;
    this.maxTokens = positiveInteger(opts.maxTokens) ?? DEFAULT_MAX_TOKENS;
    this.catalogProvider = opts.catalogProvider;
    this.apiMode = opts.apiMode ?? "auto";
    for (const descriptor of this.models ?? []) {
      this.descriptors.set(descriptor.id, descriptor);
    }
  }

  configure(cfg: ResolvedProviderConfig): void {
    const requestOverrides = parseRequestOverrides(cfg.values.requestOverrides);
    const apiKey = cfg.values.apiKey?.trim() || this.apiKey;
    const baseUrl = cfg.values.baseUrl?.trim() || undefined;
    // Only a custom endpoint may go keyless; api.openai.com without a key is a
    // config that could never run, so reject it while the user can still fix it.
    if (!resolveApiKey(apiKey) && !resolveBaseUrl(baseUrl)) {
      throw new Error(
        "An API key is required unless you set a Base URL for an OpenAI-compatible endpoint.",
      );
    }
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.requestOverrides = requestOverrides;
    this.maxTokens = positiveInteger(cfg.values.maxTokens) ?? DEFAULT_MAX_TOKENS;
    this.catalogProvider = cfg.values.catalogProvider?.trim() || undefined;
    this.apiMode = parseApiMode(cfg.values.apiMode);
    if (!this.models) this.descriptors.clear();
  }

  async listModels(): Promise<ModelDescriptor[]> {
    if (this.models) return this.models;
    const apiKey = this.resolvedApiKey();
    const configuredBaseUrl = this.resolvedBaseUrl();
    if (!apiKey && !configuredBaseUrl) throw missingCatalogCredentials("OpenAI");
    const baseUrl = (configuredBaseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");

    try {
      const response = await this.fetchFn(`${baseUrl}/models`, {
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw catalogHttpError("OpenAI", response.status);
      const body = (await response.json()) as OpenAiModelsResponse;
      const discovered: ModelDescriptor[] = (body.data ?? []).flatMap((model) => {
        if (!model.id || !isChatModel(model.id)) return [];
        return [{
          id: model.id,
          provider: "openai",
          displayName: `${model.id} (OpenAI)`,
        }];
      });
      const catalogProvider = this.catalogProvider ?? inferCatalogProvider(baseUrl);
      const enriched = catalogProvider
        ? await enrichModelDescriptors(discovered, catalogProvider, this.modelsDev)
        : discovered;
      const descriptors = enriched.map((descriptor) => ({
        ...descriptor,
        supportsTools: descriptor.supportsTools ?? true,
        supportsVision: descriptor.supportsVision ?? true,
      }));
      this.descriptors.clear();
      for (const descriptor of descriptors) this.descriptors.set(descriptor.id, descriptor);
      return descriptors;
    } catch (cause) {
      throw catalogConnectionError("OpenAI", cause);
    }
  }

  private resolvedApiKey(): string | undefined {
    return resolveApiKey(this.apiKey);
  }

  private resolvedBaseUrl(): string | undefined {
    return resolveBaseUrl(this.baseUrl);
  }

  async buildModel(modelId: string): Promise<BaseChatModel> {
    try {
      return await this.construct(modelId);
    } catch (err) {
      const code = translateOpenAIError(err);
      if (code)
        throw new OpenAiBuildError(err instanceof Error ? err.message : String(err), code, { cause: err });
      throw err;
    }
  }

  private async construct(modelId: string): Promise<BaseChatModel> {
    const configuredBaseUrl = this.resolvedBaseUrl();
    const apiKey = this.resolvedApiKey() ?? (configuredBaseUrl ? KEYLESS_API_KEY : undefined);
    if (!apiKey) {
      throw new OpenAiBuildError("No OpenAI API key configured (set OPENAI_API_KEY).", "AUTH_EXPIRED");
    }
    if (!this.descriptors.has(modelId)) {
      await this.listModels().catch(() => []);
    }
    const descriptor = this.descriptors.get(modelId);
    const configuredMax = Math.min(
      this.maxTokens,
      descriptor?.maxOutputTokens ?? Number.POSITIVE_INFINITY,
    );
    const learnedMaxTokens = this.learnedMaxTokens;
    const initialMax = Math.min(
      configuredMax,
      learnedMaxTokens.get(modelId) ?? Number.POSITIVE_INFINITY,
    );
    return createOpenAiChatModel({
      modelId,
      apiKey,
      maxTokens: initialMax,
      apiMode: this.apiMode,
      learnedMaxTokens,
      fetch: this.fetchFn,
      ...(descriptor ? { descriptor } : {}),
      ...(configuredBaseUrl ? { baseUrl: configuredBaseUrl } : {}),
      ...(this.requestOverrides ? { requestOverrides: this.requestOverrides } : {}),
    });
  }
}

function resolveApiKey(configured: string | undefined): string | undefined {
  return configured || process.env.OPENAI_API_KEY || undefined;
}

function resolveBaseUrl(configured: string | undefined): string | undefined {
  return configured || process.env.OPENAI_BASE_URL || undefined;
}

export interface OpenAiChatModelOptions {
  modelId: string;
  apiKey: string;
  maxTokens: number;
  apiMode: OpenAiApiMode;
  descriptor?: ModelDescriptor;
  learnedMaxTokens?: Map<string, number>;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Spread into the request body after LangChain's own fields, so these win. */
  requestOverrides?: RequestOverrides;
}

function normalizeOpenAIModelError(error: unknown): unknown {
  if (ContextOverflowError.isInstance(error)) return error;
  if (classifyError(error) !== "CONTEXT_LENGTH") return error;
  const cause = error instanceof Error ? error : new Error(String(error));
  return ContextOverflowError.fromError(cause);
}

interface ResponsesImageBlock {
  type?: string;
  source_type?: string;
  mime_type?: string;
  data?: string;
  url?: string;
  metadata?: { detail?: unknown };
}

// @langchain/openai@1.5.5 emits Chat Completions image blocks inside Responses input.
function projectImagesForResponses(messages: BaseMessage[]): BaseMessage[] {
  let changed = false;
  const projected = messages.map((message) => {
    if (typeof message.getType !== "function" || message.getType() !== "human") {
      return message;
    }
    if (!Array.isArray(message.content)) return message;

    let contentChanged = false;
    const content = message.content.map((item) => {
      if (!item || typeof item !== "object") return item;
      const block = item as ResponsesImageBlock;
      if (block.type !== "image") return item;
      const imageUrl = block.source_type === "base64" && typeof block.data === "string"
        ? `data:${block.mime_type ?? "image/png"};base64,${block.data}`
        : block.source_type === "url" && typeof block.url === "string"
        ? block.url
        : undefined;
      if (!imageUrl) return item;

      contentChanged = true;
      const detail = block.metadata?.detail;
      return {
        type: "input_image",
        image_url: imageUrl,
        detail: detail === "low" || detail === "high" ? detail : "auto",
      };
    });
    if (!contentChanged) return message;

    changed = true;
    const clone = Object.create(Object.getPrototypeOf(message));
    Object.assign(clone, message, { content });
    return clone as BaseMessage;
  });
  return changed ? projected : messages;
}

export async function createOpenAiChatModel(
  options: OpenAiChatModelOptions,
): Promise<BaseChatModel> {
  const { ChatOpenAI } = await import("@langchain/openai");
  const {
    modelId,
    apiKey,
    maxTokens,
    apiMode,
    descriptor,
    learnedMaxTokens,
    baseUrl,
    fetch: fetchFn,
    requestOverrides,
  } = options;
  const fields = {
    model: modelId,
    apiKey,
    maxTokens,
    useResponsesApi: apiMode === "responses",
    ...(requestOverrides ? { modelKwargs: requestOverrides } : {}),
    ...((baseUrl || fetchFn)
      ? {
          configuration: {
            ...(baseUrl ? { baseURL: baseUrl } : {}),
            ...(fetchFn ? { fetch: fetchFn } : {}),
          },
        }
      : {}),
  };

  class DialectChatOpenAI extends ChatOpenAI {
    override get profile() {
      return withContextWindow(super.profile, descriptor?.contextWindow);
    }

    private outbound(
      messages: BaseMessage[],
      callOptions: this["ParsedCallOptions"],
    ): BaseMessage[] {
      return this._useResponsesApi(callOptions)
        ? projectImagesForResponses(messages)
        : messages;
    }

    protected override _useResponsesApi(
      callOptions: this["ParsedCallOptions"] | undefined,
    ): boolean {
      if (apiMode === "responses") return true;
      if (apiMode === "chat-completions") return false;
      return super._useResponsesApi(callOptions);
    }

    override async _generate(
      messages: BaseMessage[],
      callOptions: this["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun,
    ): Promise<ChatResult> {
      try {
        return await super._generate(this.outbound(messages, callOptions), callOptions, runManager);
      } catch (error) {
        throw normalizeOpenAIModelError(error);
      }
    }

    override async *_streamResponseChunks(
      messages: BaseMessage[],
      callOptions: this["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun,
    ): AsyncGenerator<ChatGenerationChunk> {
      try {
        yield* super._streamResponseChunks(
          this.outbound(messages, callOptions),
          callOptions,
          runManager,
        );
      } catch (error) {
        throw normalizeOpenAIModelError(error);
      }
    }

    override async *_streamChatModelEvents(
      messages: BaseMessage[],
      callOptions: this["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun,
    ) {
      try {
        yield* super._streamChatModelEvents(
          this.outbound(messages, callOptions),
          callOptions,
          runManager,
        );
      } catch (error) {
        throw normalizeOpenAIModelError(error);
      }
    }

    override withConfig(config: Partial<this["ParsedCallOptions"]>) {
      const model = this.clone(this.fields);
      model.defaultOptions = {
        ...this.defaultOptions,
        ...config,
      };
      return model;
    }

    protected clone(fields?: ChatOpenAIFields): DialectChatOpenAI {
      return new DialectChatOpenAI(fields);
    }
  }

  class AdaptiveChatOpenAI extends DialectChatOpenAI {
    protected override clone(fields?: ChatOpenAIFields): AdaptiveChatOpenAI {
      return new AdaptiveChatOpenAI(fields);
    }

    override async _generate(
      messages: BaseMessage[],
      callOptions: this["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun,
    ): Promise<ChatResult> {
      const outboundMessages = this._useResponsesApi(callOptions)
        ? normalizeMultimodalToolResultsForOpenAiResponses(messages)
        : messages;
      try {
        return await super._generate(outboundMessages, callOptions, runManager);
      } catch (error) {
        const retry = retryModel(error);
        if (!retry) throw error;
        return retry._generate(outboundMessages, callOptions, runManager);
      }
    }

    override async *_streamResponseChunks(
      messages: BaseMessage[],
      callOptions: this["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun,
    ): AsyncGenerator<ChatGenerationChunk> {
      const outboundMessages = this._useResponsesApi(callOptions)
        ? normalizeMultimodalToolResultsForOpenAiResponses(messages)
        : messages;
      let emitted = false;
      try {
        for await (const chunk of super._streamResponseChunks(
          outboundMessages,
          callOptions,
          runManager,
        )) {
          emitted = true;
          yield chunk;
        }
      } catch (error) {
        const retry = emitted ? undefined : retryModel(error);
        if (!retry) throw error;
        yield* retry._streamResponseChunks(outboundMessages, callOptions, runManager);
      }
    }

    override async *_streamChatModelEvents(
      messages: BaseMessage[],
      callOptions: this["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun,
    ): AsyncGenerator<ChatModelStreamEvent> {
      const outboundMessages = this._useResponsesApi(callOptions)
        ? normalizeMultimodalToolResultsForOpenAiResponses(messages)
        : messages;
      let emitted = false;
      try {
        for await (const event of super._streamChatModelEvents(
          outboundMessages,
          callOptions,
          runManager,
        )) {
          emitted = true;
          yield event;
        }
      } catch (error) {
        const retry = emitted ? undefined : retryModel(error);
        if (!retry) throw error;
        yield* retry._streamChatModelEvents(outboundMessages, callOptions, runManager);
      }
    }
  }

  const retryModel = (error: unknown) => {
    const retryCap = retryOutputCap(error, maxTokens);
    if (retryCap === undefined) return undefined;
    learnedMaxTokens?.set(modelId, retryCap);
    return new DialectChatOpenAI({ ...fields, maxTokens: retryCap });
  };

  return new AdaptiveChatOpenAI(fields);
}

/** The models API includes embeddings, image, audio, and moderation models. */
export function isChatModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return ![
    "embedding",
    "dall-e",
    "whisper",
    "moderation",
    "realtime",
    "gpt-image",
    "chatgpt-image",
    "tts-",
    "sora",
  ].some((nonChat) => id.includes(nonChat));
}

function inferCatalogProvider(baseUrl: string): string | undefined {
  const hostname = new URL(baseUrl).hostname;
  if (hostname === "api.openai.com") return "openai";
  if (hostname === "ai-gateway.vercel.sh") return "vercel";
  return undefined;
}

function positiveInteger(value: number | string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseApiMode(value: string | undefined): OpenAiApiMode {
  return value === "responses" || value === "chat-completions" ? value : "auto";
}

export function retryOutputCap(error: unknown, current: number): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!/max_tokens/i.test(message)) return undefined;
  const total = /max_total_tokens[^0-9]{0,20}(\d+)/i.exec(message)?.[1];
  if (!total) return undefined;
  const safe = Number(total);
  if (!Number.isSafeInteger(safe) || safe <= 0 || safe >= current) return undefined;
  const next = Math.min(DEFAULT_MAX_TOKENS, safe);
  return Number.isSafeInteger(next) && next > 0 && next < current ? next : undefined;
}
