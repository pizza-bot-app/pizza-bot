/** Google Gemini provider backed by the unified `ChatGoogle` integration. */
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatModelStreamEvent } from "@langchain/core/language_models/event";
import type { BaseMessage } from "@langchain/core/messages";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatGenerationChunk, ChatResult } from "@langchain/core/outputs";
import type { GoogleClassifier } from "@langchain/google/node";
import type {
  DecisionCapability,
  DecisionModel,
  DecisionRequest,
  DecisionResult,
  ModelDescriptor,
  ModelProvider,
  ProviderAuthMethod,
  ResolvedProviderConfig,
} from "@pizza-bot/core";
import {
  convertGoogleChunksToEvents,
  prepareGoogleMessages,
} from "./google-tool-call-fix.js";
import { sanitizeGeminiTools } from "./google-schema-fix.js";
import {
  enrichModelDescriptor,
  resolveModelsDevCatalog,
  type ModelsDevCatalogLoader,
  type ModelsDevModel,
} from "../models-dev.js";
import { withContextWindow } from "../model-profile.js";
import {
  catalogConnectionError,
  catalogHttpError,
  missingCatalogCredentials,
} from "../catalog-error.js";

const DEFAULT_AI_API_BASE = "https://generativelanguage.googleapis.com";
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_CATALOG_PAGES = 10;
const VERTEX_FALLBACK_MODEL = "gemini-2.5-flash";
// AI Studio's model listing does not name decision models.
const DECISION_MODELS = ["gemini-decision-2"] as const;
const DEFAULT_VERTEX_LOCATION = "global";

const AI_STUDIO_LABEL = "Google AI Studio";
const VERTEX_EXPRESS_LABEL = "Vertex AI Express";
const VERTEX_PROJECT_LABEL = "Vertex AI";

type GooglePlatform = "gai" | "gcp";
type GooglePlatformSetting = GooglePlatform | "auto";

interface GoogleModel {
  name?: string;
  displayName?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
}

interface GoogleModelsResponse {
  models?: GoogleModel[];
  nextPageToken?: string;
}

interface DiscoveryResult {
  platform: GooglePlatform;
  models: ModelDescriptor[];
}

export interface GoogleProviderOptions {
  apiKey?: string;
  /** Backwards-compatible alias for `aiApiBase`. */
  apiBase?: string;
  aiApiBase?: string;
  fetch?: typeof fetch;
  modelsDev?: ModelsDevCatalogLoader;
  modelsDevFetch?: typeof fetch;
  maxOutputTokens?: number;
  platform?: GooglePlatformSetting;
  /** Routes Vertex AI through a project-qualified endpoint instead of Vertex AI Express. */
  project?: string;
  location?: string;
  models?: ModelDescriptor[];
}

class GoogleBuildError extends Error {
  constructor(
    message: string,
    readonly code: "AUTH_EXPIRED" | "RATE_LIMIT",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GoogleBuildError";
  }
}

const AUTH_SCHEMA: readonly ProviderAuthMethod[] = [
  {
    id: "api-key",
    label: "API key",
    fields: [
      { key: "apiKey", label: "Google API key", type: "password", required: true },
      {
        key: "platform",
        label: "Platform",
        type: "select",
        required: true,
        default: "auto",
        options: [
          { value: "auto", label: "Auto-detect" },
          { value: "gai", label: AI_STUDIO_LABEL },
          { value: "gcp", label: VERTEX_EXPRESS_LABEL },
        ],
      },
      {
        key: "project",
        label: "Vertex AI project ID",
        type: "text",
        required: false,
        hint:
          "Google Cloud project ID or number for Vertex AI. Optional: when Vertex AI Express does not serve a model, such as Gemini 4, the key's own project is used. Under Auto-detect, setting it selects Vertex AI.",
      },
      {
        key: "location",
        label: "Vertex AI location",
        type: "text",
        required: false,
        default: DEFAULT_VERTEX_LOCATION,
        hint: "Region for project-qualified Vertex AI requests. global serves the most models.",
      },
      {
        key: "maxOutputTokens",
        label: "Output token budget",
        type: "text",
        required: false,
        default: String(DEFAULT_MAX_OUTPUT_TOKENS),
      },
    ],
  },
];

export class GoogleLangChainModelProvider implements ModelProvider {
  readonly id = "google";
  readonly label = "Google";
  // Vertex AI's Decisions API takes only OAuth2 credentials, and this provider authenticates with an API key.
  readonly decisions: DecisionCapability = {
    listModels: async () => {
      const apiKey = this.resolveApiKey();
      if (!apiKey) throw missingCatalogCredentials("Google");
      let platform: GooglePlatform;
      try {
        platform = await this.platformForBuild(apiKey);
      } catch (cause) {
        throw catalogConnectionError("Google", cause);
      }
      if (platform === "gcp") return [];
      return DECISION_MODELS.map((id) => ({ id, provider: "google", displayName: `${id} (Google)` }));
    },
    buildModel: async (modelId) => {
      const apiKey = this.resolveApiKey();
      if (!apiKey) {
        throw new GoogleBuildError(
          "No Google API key configured (set GOOGLE_API_KEY or GEMINI_API_KEY).",
          "AUTH_EXPIRED",
        );
      }
      if ((await this.platformForBuild(apiKey)) === "gcp") {
        throw new Error(
          "Vertex AI's Decisions API does not accept API keys. Use a Google AI Studio API key, or openrouter:google/gemini-decision-2.",
        );
      }
      const { GoogleClassifier } = await import("@langchain/google/node");
      const fetchFn = this.fetchFn;
      return new GoogleDecisionModel(new GoogleClassifier({
        model: modelId,
        apiKey,
        platformType: "gai",
        endpoint: this.aiApiBase,
        apiClient: {
          hasApiKey: () => true,
          getProjectId: () => Promise.reject(new Error("Google AI Studio requests carry no project.")),
          fetch: (request: Request) => {
            request.headers.set("x-goog-api-key", apiKey);
            return fetchFn(request);
          },
        },
      }));
    },
  };
  private readonly aiApiBase: string;
  private readonly fetchFn: typeof fetch;
  private readonly modelsDev: ModelsDevCatalogLoader;
  private readonly models: ModelDescriptor[] | undefined;
  private readonly descriptors = new Map<string, ModelDescriptor>();
  private apiKey: string | undefined;
  private maxOutputTokens: number;
  private platform: GooglePlatformSetting;
  private project: string | undefined;
  private location: string | undefined;
  private learnedProject: string | undefined;
  private detectedPlatform: GooglePlatform | undefined;
  private aiStudioGeneration: Promise<boolean> | undefined;
  private discovery: Promise<DiscoveryResult> | undefined;

  /**
   * Names the Vertex AI endpoint actually in use, and under Auto-detect the
   * platform it settled on; the static schema cannot know either.
   */
  get authSchema(): readonly ProviderAuthMethod[] {
    const vertexLabel = this.vertexProject() ? VERTEX_PROJECT_LABEL : VERTEX_EXPRESS_LABEL;
    const active = this.platform === "auto" ? this.activePlatform() : undefined;
    if (vertexLabel === VERTEX_EXPRESS_LABEL && !active) return AUTH_SCHEMA;
    const labels: Record<GooglePlatform, string> = { gai: AI_STUDIO_LABEL, gcp: vertexLabel };
    return AUTH_SCHEMA.map((method) => ({
      ...method,
      fields: method.fields.map((field) =>
        field.key === "platform" && field.options
          ? {
              ...field,
              options: field.options.map((option) =>
                option.value === "auto"
                  ? active
                    ? { ...option, label: `${option.label} (using ${labels[active]})` }
                    : option
                  : option.value === "gcp"
                    ? { ...option, label: vertexLabel }
                    : option,
              ),
            }
          : field,
      ),
    }));
  }

  constructor(opts: GoogleProviderOptions = {}) {
    this.aiApiBase = (
      opts.aiApiBase ??
      opts.apiBase ??
      DEFAULT_AI_API_BASE
    ).replace(/\/$/, "");
    this.fetchFn = opts.fetch ?? fetch;
    this.modelsDev = resolveModelsDevCatalog(opts.modelsDev, opts.modelsDevFetch);
    this.models = opts.models;
    this.apiKey = opts.apiKey;
    this.maxOutputTokens =
      positiveInteger(opts.maxOutputTokens) ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.platform = validPlatform(opts.platform) ?? "auto";
    this.project = nonEmpty(opts.project);
    this.location = nonEmpty(opts.location);
    for (const descriptor of opts.models ?? []) {
      this.descriptors.set(descriptor.id, descriptor);
    }
  }

  configure(cfg: ResolvedProviderConfig): void {
    const key = cfg.values.apiKey?.trim();
    if (key) this.apiKey = key;
    this.maxOutputTokens =
      positiveInteger(cfg.values.maxOutputTokens) ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.platform = validPlatform(cfg.values.platform) ?? "auto";
    this.project = nonEmpty(cfg.values.project);
    this.location = nonEmpty(cfg.values.location);
    this.learnedProject = undefined;
    this.detectedPlatform = undefined;
    this.aiStudioGeneration = undefined;
    this.discovery = undefined;
    if (!this.models) this.descriptors.clear();
  }

  async listModels(): Promise<ModelDescriptor[]> {
    if (this.models) return this.models;
    const apiKey = this.resolveApiKey();
    if (!apiKey) throw missingCatalogCredentials("Google");

    try {
      const result = await this.sharedDiscovery(apiKey);
      this.detectedPlatform = result.platform;
      this.descriptors.clear();
      for (const descriptor of result.models) {
        this.descriptors.set(descriptor.id, descriptor);
      }
      return result.models;
    } catch (cause) {
      throw catalogConnectionError("Google", cause);
    }
  }

  async buildModel(modelId: string): Promise<BaseChatModel> {
    try {
      return await this.construct(modelId);
    } catch (error) {
      const code = translateGoogleError(error);
      if (code) {
        throw new GoogleBuildError(
          error instanceof Error ? error.message : String(error),
          code,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private async construct(modelId: string): Promise<BaseChatModel> {
    const { ChatGoogle } = await import("@langchain/google/node");
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new GoogleBuildError(
        "No Google API key configured (set GOOGLE_API_KEY or GEMINI_API_KEY).",
        "AUTH_EXPIRED",
      );
    }
    if (!this.descriptors.has(modelId)) {
      await this.listModels().catch(() => []);
    }
    const platform = await this.platformForBuild(apiKey);
    const descriptor = this.descriptors.get(modelId);
    const advertisedMax = descriptor?.maxOutputTokens;
    const maxOutputTokens = Math.min(
      this.maxOutputTokens,
      advertisedMax ?? Number.POSITIVE_INFINITY,
    );
    // Vertex AI Express URLs carry no project or location, and Google serves them
    // from us-central1, where models offered only on `global` or a multi-region
    // are not found. The same API key authenticates the project-qualified URL.
    let vertexProject = platform === "gcp" ? this.vertexProject() : undefined;
    const location = this.vertexLocation();
    if (vertexProject) {
      // Both values are spliced into the endpoint's hostname and path, which receive the API key.
      assertVertexSegment("project ID", vertexProject);
      assertVertexSegment("location", location);
    }
    const expressOnly = platform === "gcp" && !vertexProject;
    // Express names the key's own project in its not-found error, so the first
    // such failure moves this model, and the provider's later ones, onto it.
    const routeToProject = (error: unknown): boolean => {
      const project = expressOnly && !vertexProject ? expressProjectNumber(error) : undefined;
      if (!project) return false;
      assertVertexSegment("location", location);
      vertexProject = project;
      this.learnedProject = project;
      return true;
    };
    const normalizeError = (error: unknown): unknown =>
      expressOnly && !vertexProject ? withExpressRegionHint(error) : error;
    class ThoughtSignatureSafeChatGoogle extends ChatGoogle {
      constructor(fields: ConstructorParameters<typeof ChatGoogle>[0]) {
        super(fields);
        const projectId = this.apiClient.getProjectId.bind(this.apiClient);
        this.apiClient.getProjectId = async () => vertexProject ?? projectId();
      }

      override get isVertexExpress() {
        return vertexProject ? false : super.isVertexExpress;
      }

      override get location() {
        return vertexProject ? location : super.location;
      }

      override get profile() {
        return withContextWindow(super.profile, descriptor?.contextWindow);
      }

      override invocationParams(options: this["ParsedCallOptions"]) {
        const params = super.invocationParams(options);
        if (!Array.isArray(params.tools)) return params;
        return { ...params, tools: sanitizeGeminiTools(params.tools) };
      }

      override async _generate(
        messages: BaseMessage[],
        options: this["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun,
      ): Promise<ChatResult> {
        const attempt = () =>
          super._generate(prepareGoogleMessages(messages), options, runManager);
        try {
          return await attempt();
        } catch (error) {
          if (!routeToProject(error)) throw normalizeError(error);
        }
        return attempt();
      }

      override async *_streamResponseChunks(
        messages: BaseMessage[],
        options: this["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun,
      ): AsyncGenerator<ChatGenerationChunk> {
        yield* withProjectRetry(
          () => super._streamResponseChunks(prepareGoogleMessages(messages), options, runManager),
          routeToProject,
          normalizeError,
        );
      }

      override async *_streamChatModelEvents(
        messages: BaseMessage[],
        options: this["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun,
      ): AsyncGenerator<ChatModelStreamEvent> {
        yield* convertGoogleChunksToEvents(
          withProjectRetry(
            () => super._streamResponseChunks(prepareGoogleMessages(messages), options, runManager),
            routeToProject,
            normalizeError,
          ),
        );
      }
    }

    return new ThoughtSignatureSafeChatGoogle({
      model: modelId,
      apiKey,
      platformType: platform,
      ...(Number.isFinite(maxOutputTokens) ? { maxOutputTokens } : {}),
    });
  }

  /** A project ID only applies to Vertex AI, so setting one under auto-detect selects it. */
  private requestedPlatform(): GooglePlatformSetting {
    return this.platform === "auto" && this.project ? "gcp" : this.platform;
  }

  private activePlatform(): GooglePlatform | undefined {
    const requested = this.requestedPlatform();
    return requested === "auto" ? this.detectedPlatform : requested;
  }

  /** Only consulted on Vertex AI: an ambient project must not pull an AI Studio key onto Vertex. */
  private vertexProject(): string | undefined {
    return this.project ?? nonEmpty(process.env.GOOGLE_CLOUD_PROJECT) ?? this.learnedProject;
  }

  private vertexLocation(): string {
    return (
      this.location ??
      nonEmpty(process.env.GOOGLE_CLOUD_LOCATION) ??
      DEFAULT_VERTEX_LOCATION
    );
  }

  private async platformForBuild(apiKey: string): Promise<GooglePlatform> {
    const requested = this.requestedPlatform();
    if (requested !== "auto") return requested;
    if (this.detectedPlatform) return this.detectedPlatform;
    if (this.models) return "gai";
    const result = await this.sharedDiscovery(apiKey);
    this.detectedPlatform = result.platform;
    for (const descriptor of result.models) {
      this.descriptors.set(descriptor.id, descriptor);
    }
    return result.platform;
  }

  /** The chat and decision catalogs load together, so concurrent callers share one discovery; later ones run afresh. */
  private sharedDiscovery(apiKey: string): Promise<DiscoveryResult> {
    if (this.discovery) return this.discovery;
    const discovery = this.discover(apiKey).finally(() => {
      if (this.discovery === discovery) this.discovery = undefined;
    });
    this.discovery = discovery;
    return discovery;
  }

  private async discover(apiKey: string): Promise<DiscoveryResult> {
    const requested = this.requestedPlatform();
    if (requested !== "gcp") {
      const models = await this.discoverAiModels(apiKey);
      // An explicit choice is honored as given; only auto-detect needs the evidence.
      if (models && requested === "gai") return { platform: "gai", models };
      if (models && (await this.aiStudioCanGenerate(apiKey, models))) {
        return { platform: "gai", models };
      }
    }

    const models = await this.discoverModelsDev("google-vertex");
    return {
      platform: "gcp",
      models:
        models.length > 0
          ? models
          : [
              {
                id: VERTEX_FALLBACK_MODEL,
                provider: "google",
                displayName: `${VERTEX_FALLBACK_MODEL} (Google)`,
                supportsTools: true,
                supportsVision: true,
              },
            ],
    };
  }

  private async discoverAiModels(
    apiKey: string,
  ): Promise<ModelDescriptor[] | undefined> {
    const discovered: ModelDescriptor[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
      const url = new URL(`${this.aiApiBase}/v1beta/models`);
      url.searchParams.set("pageSize", "1000");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const response = await this.fetchFn(url, {
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        // Auto-detect reads a rejection as "try Vertex AI"; an explicit choice has no fallback.
        if (this.requestedPlatform() === "gai") {
          throw catalogHttpError("Google", response.status);
        }
        return undefined;
      }
      const body = (await response.json()) as GoogleModelsResponse;
      for (const model of body.models ?? []) {
        const descriptor = googleModelDescriptor(model);
        if (descriptor) discovered.push(descriptor);
      }
      pageToken = body.nextPageToken?.trim() || undefined;
      if (!pageToken) break;
    }
    return uniqueModels(discovered);
  }

  /**
   * Listing models proves only that the key is known to AI Studio, not that the
   * platform will serve a generation — depleted prepay credits and a key blocked
   * for the API both list fine and then fail every run.
   */
  private async aiStudioCanGenerate(
    apiKey: string,
    models: readonly ModelDescriptor[],
  ): Promise<boolean> {
    this.aiStudioGeneration ??= this.probeAiGeneration(apiKey, models);
    return this.aiStudioGeneration;
  }

  private async probeAiGeneration(
    apiKey: string,
    models: readonly ModelDescriptor[],
  ): Promise<boolean> {
    const probe = probeModelId(models);
    if (!probe) return true;
    try {
      const response = await this.fetchFn(
        `${this.aiApiBase}/v1beta/models/${probe}:generateContent`,
        {
          method: "POST",
          headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
            generationConfig: { maxOutputTokens: 1 },
          }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        },
      );
      if (response.ok) return true;
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      return !platformRejected(response.status, body.error?.message ?? "");
    } catch {
      // A transient failure is no evidence about the platform; keep the listing's verdict.
      return true;
    }
  }

  private async discoverModelsDev(provider: string): Promise<ModelDescriptor[]> {
    const models = await this.modelsDev.models(provider);
    return Object.entries(models ?? {})
      .flatMap(([id, model]) => {
        const descriptor = modelsDevDescriptor(id, model);
        return descriptor ? [descriptor] : [];
      })
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  private resolveApiKey(): string | undefined {
    return (
      this.apiKey ??
      process.env.GOOGLE_API_KEY ??
      process.env.GEMINI_API_KEY
    );
  }
}

class GoogleDecisionModel implements DecisionModel {
  constructor(private readonly classifier: Pick<GoogleClassifier, "invoke" | "model">) {}

  get model(): string {
    return this.classifier.model;
  }

  async decide(request: DecisionRequest, options: { signal?: AbortSignal } = {}): Promise<DecisionResult> {
    try {
      const response = await this.classifier.invoke(request, options.signal ? { signal: options.signal } : {});
      return { model: response.model, answers: { ...response.answers } };
    } catch (error) {
      const code = translateGoogleError(error);
      if (!code) throw error;
      throw new GoogleBuildError(error instanceof Error ? error.message : String(error), code, { cause: error });
    }
  }
}

export function googleModelDescriptor(
  model: GoogleModel,
): ModelDescriptor | undefined {
  if (
    !model.name ||
    !model.supportedGenerationMethods?.includes("generateContent")
  ) {
    return undefined;
  }
  const id = model.name.startsWith("models/")
    ? model.name.slice("models/".length)
    : model.name;
  if (!id) return undefined;
  return {
    id,
    provider: "google",
    displayName: `${model.displayName?.trim() || id} (Google)`,
    ...(positiveInteger(model.inputTokenLimit)
      ? { contextWindow: model.inputTokenLimit }
      : {}),
    ...(positiveInteger(model.outputTokenLimit)
      ? { maxOutputTokens: model.outputTokenLimit }
      : {}),
    supportsTools: true,
    supportsVision: true,
  };
}

function modelsDevDescriptor(
  id: string,
  model: ModelsDevModel,
): ModelDescriptor | undefined {
  if (
    (!id.startsWith("gemini-") && !id.startsWith("gemma-")) ||
    id.includes("embedding") ||
    (model.modalities?.output &&
      !model.modalities.output.includes("text"))
  ) {
    return undefined;
  }
  const descriptor = enrichModelDescriptor({
    id,
    provider: "google",
    displayName: `${model.name?.trim() || id} (Google)`,
  }, model);
  return {
    ...descriptor,
    supportsTools: descriptor.supportsTools ?? true,
    supportsVision: descriptor.supportsVision ?? true,
  };
}

export function translateGoogleError(
  error: unknown,
): "AUTH_EXPIRED" | "RATE_LIMIT" | undefined {
  const status = statusOf(error);
  const message =
    error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const normalized = message.toLowerCase();
  // A key blocked for the API is valid; re-authenticating cannot enable the service.
  if (serviceBlocked(normalized)) return undefined;
  if (status === 401 || status === 403) return "AUTH_EXPIRED";
  if (status === 429) return "RATE_LIMIT";
  if (
    normalized.includes("api key not valid") ||
    normalized.includes("api_key_invalid") ||
    normalized.includes("invalid api key") ||
    normalized.includes("unauthenticated") ||
    normalized.includes("permission denied")
  ) {
    return "AUTH_EXPIRED";
  }
  if (
    normalized.includes("resource_exhausted") ||
    normalized.includes("rate limit") ||
    normalized.includes("too many requests")
  ) {
    return "RATE_LIMIT";
  }
  return undefined;
}

/** Terminal for the platform, as opposed to a rate limit or a bad model id. */
function platformRejected(status: number, message: string): boolean {
  const normalized = message.toLowerCase();
  if (status === 403) return true;
  return status === 429 && /credit|billing|prepay/.test(normalized);
}

function serviceBlocked(normalized: string): boolean {
  return (
    normalized.includes("api_key_service_blocked") ||
    normalized.includes("are blocked") ||
    normalized.includes("has not been used in project") ||
    normalized.includes("it is disabled")
  );
}

/** The cheapest model available, so verifying a platform costs as little as possible. */
function probeModelId(models: readonly ModelDescriptor[]): string | undefined {
  const byPreference = ["flash-lite", "flash"];
  for (const hint of byPreference) {
    const match = models.find((model) => model.id.includes(hint));
    if (match) return match.id;
  }
  return models[0]?.id;
}

function expressProjectNumber(error: unknown): string | undefined {
  if (!(error instanceof Error) || !/publisher model .* was not found/i.test(error.message)) {
    return undefined;
  }
  return /projects\/(\d+)\/locations\//.exec(error.message)?.[1];
}

/** Retries once on the key's project, but never after output has reached the caller. */
async function* withProjectRetry<T>(
  stream: () => AsyncGenerator<T>,
  routeToProject: (error: unknown) => boolean,
  normalizeError: (error: unknown) => unknown,
): AsyncGenerator<T> {
  let yielded = false;
  try {
    for await (const chunk of stream()) {
      yielded = true;
      yield chunk;
    }
    return;
  } catch (error) {
    if (yielded || !routeToProject(error)) throw normalizeError(error);
  }
  yield* stream();
}

/**
 * Vertex AI Express resolves to us-central1, so a model served only on `global` or a
 * multi-region reads as missing; the fix is a project-qualified endpoint.
 */
function withExpressRegionHint(error: unknown): unknown {
  if (!(error instanceof Error) || !/publisher model .* was not found/i.test(error.message)) {
    return error;
  }
  return Object.assign(
    new Error(
      `${error.message} Vertex AI Express serves only us-central1. To use a model offered on the global or multi-region endpoints, set a Vertex AI project ID for the Google provider in Settings.`,
      { cause: error },
    ),
    { code: "MODEL_UNAVAILABLE" as const },
  );
}

function validPlatform(value: string | undefined): GooglePlatformSetting | undefined {
  return value === "auto" || value === "gai" || value === "gcp"
    ? value
    : undefined;
}

function assertVertexSegment(name: string, value: string): void {
  if (!/^[a-z0-9-]+$/.test(value)) {
    throw new Error(
      `Invalid Vertex AI ${name} "${value}": use only lowercase letters, digits, and hyphens.`,
    );
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function uniqueModels(models: ModelDescriptor[]): ModelDescriptor[] {
  return [...new Map(models.map((model) => [model.id, model])).values()];
}

function positiveInteger(
  value: number | string | undefined,
): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  // `@langchain/google`'s RequestError carries `statusCode`.
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  if (typeof status === "number") return status;
  return typeof statusCode === "number" ? statusCode : undefined;
}
