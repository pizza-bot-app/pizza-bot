import type { ModelsInfo, ProviderView, StatusInfo } from "@/api-client";

/** Shown before "More providers", in this order. */
export const FEATURED_PROVIDERS: Readonly<Record<string, string>> = {
  anthropic: "Claude models. Needs an API key.",
  openai: "GPT models. Needs an API key.",
  google: "Gemini models. Needs an API key.",
  bedrock: "Models through your AWS account.",
  openrouter: "Many models with one API key.",
  ollama: "Free models that run on your own computer.",
};

export interface SetupProvider {
  provider: ProviderView;
  ready: boolean;
  featured: boolean;
}

/** Providers that already have a usable model come first, then featured ones. */
export function setupProviders(providers: readonly ProviderView[], models: ModelsInfo): SetupProvider[] {
  const ready = new Set(models.models.map((model) => model.provider));
  const order = Object.keys(FEATURED_PROVIDERS);
  const rank = (choice: SetupProvider) =>
    choice.ready ? -1 : choice.featured ? order.indexOf(choice.provider.id) : order.length;
  return providers
    .filter((provider) => provider.configurable || ready.has(provider.id))
    .map((provider) => ({
      provider,
      ready: ready.has(provider.id),
      featured: provider.id in FEATURED_PROVIDERS,
    }))
    .sort((a, b) => rank(a) - rank(b));
}

export function recommendedModel(models: ModelsInfo["models"], all: ModelsInfo): string | undefined {
  for (const id of [all.automatic, all.default]) {
    if (id && models.some((model) => model.id === id)) return id;
  }
  return models[0]?.id;
}

/** Opens by itself only on an install nobody has set up or used, so it never covers existing work. */
export function shouldOpenSetup({
  inference,
  providers,
  threadCount,
  skipped,
}: {
  inference: StatusInfo["inference"] | undefined;
  providers: readonly ProviderView[];
  threadCount: number | undefined;
  skipped: boolean;
}): boolean {
  return !skipped && threadCount === 0 && providers.length > 0 && nothingChosen(inference, providers);
}

/**
 * The composer's "no model" notice. Sending is blocked only when no model was ever
 * available: an empty catalog can also mean a provider, which may need no saved settings,
 * is briefly unreachable.
 */
export function composerSetup(
  inference: StatusInfo["inference"] | undefined,
  providers: readonly ProviderView[],
): { blocked: boolean } | undefined {
  if (!inference?.setupRequired) return undefined;
  return {
    blocked: providers.length > 0 && !inference.modelSeen && nothingChosen(inference, providers),
  };
}

function nothingChosen(
  inference: StatusInfo["inference"] | undefined,
  providers: readonly ProviderView[],
): boolean {
  return inference?.modelChosen === false && !providers.some((provider) => provider.config !== undefined);
}

export function testFailureHint(code: string, providerLabel: string): string | undefined {
  switch (code) {
    case "AUTH_EXPIRED":
      return `${providerLabel} did not accept these credentials, or they can't use this model.`;
    case "MODEL_UNAVAILABLE":
      return "This model isn't available to your account. Try another one.";
    case "RATE_LIMIT":
      return `${providerLabel} is limiting requests. Check your plan or credit, then try again.`;
    case "TIMEOUT":
      return "The model took too long to answer. Try again, or choose a smaller model.";
    default:
      return undefined;
  }
}

const SKIPPED_KEY = "pizza-setup-skipped";

export function readSetupSkipped(): boolean {
  try {
    return localStorage.getItem(SKIPPED_KEY) === "true";
  } catch {
    return false;
  }
}

export function rememberSetupSkipped(): void {
  try {
    localStorage.setItem(SKIPPED_KEY, "true");
  } catch {
    // Storage can be blocked; setup then offers itself again next time.
  }
}
