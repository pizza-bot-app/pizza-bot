import type { ModelsInfo, ProviderView, StatusInfo } from "@/api-client";
import { L } from "./lexicon.js";

export type ModelOption = ModelsInfo["models"][number];

export interface ModelGroup {
  provider: string;
  models: Array<{ model: ModelOption; index: number }>;
}

export function groupModelsByProvider(models: ModelOption[]): ModelGroup[] {
  const groups = new Map<string, Array<{ model: ModelOption; index: number }>>();
  models.forEach((model, index) => {
    const group = groups.get(model.provider) ?? [];
    group.push({ model, index });
    groups.set(model.provider, group);
  });
  return Array.from(groups, ([provider, group]) => ({ provider, models: group }));
}

export interface ModelFavorites {
  ids: readonly string[];
  toggle: (modelId: string) => void;
}

export interface ModelSection {
  key: string;
  label: string;
  models: Array<{ model: ModelOption; index: number }>;
}

/** Favorites first, then provider groups; `index` is the row's position in render order. */
export function sectionModels(
  models: ModelOption[],
  favoriteIds: readonly string[],
  labels?: Readonly<Record<string, string>>,
): ModelSection[] {
  const favorites = new Set(favoriteIds);
  const groups = [
    { key: "favorites", label: L.modelFavorites, models: models.filter((model) => favorites.has(model.id)) },
    ...groupModelsByProvider(models.filter((model) => !favorites.has(model.id))).map((group) => ({
      key: `provider:${group.provider}`,
      label: providerLabel(group.provider, labels),
      models: group.models.map(({ model }) => model),
    })),
  ];
  let index = 0;
  return groups
    .filter((group) => group.models.length > 0)
    .map((group) => ({ ...group, models: group.models.map((model) => ({ model, index: index++ })) }));
}

/** Falls back to the title-cased id for a provider the server sent no label for. */
export function providerLabel(provider: string, labels?: Readonly<Record<string, string>>): string {
  const known = labels?.[provider];
  if (known) return known;
  return provider
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function configuredModels(models: ModelsInfo, providers: ProviderView[]): ModelsInfo {
  const configuredProviderIds = new Set(
    providers
      .filter((provider) => provider.availableWithoutConfig || provider.config !== undefined)
      .map((provider) => provider.id),
  );
  const available = models.models.filter((model) => configuredProviderIds.has(model.provider));
  const decisionModels = models.decisionModels?.filter((model) => configuredProviderIds.has(model.provider));
  const defaultModel = available.some((model) => model.id === models.default)
    ? models.default
    : available[0]?.id ?? "";

  return { ...models, models: available, ...(decisionModels ? { decisionModels } : {}), default: defaultModel };
}

export function availableModels(
  models: ModelsInfo,
  providers: StatusInfo["inference"]["providers"] | undefined,
): ModelsInfo {
  if (providers === undefined) return models;

  const connectedProviderIds = new Set(
    providers
      .filter((provider) => provider.status === "connected")
      .map((provider) => provider.name),
  );
  const available = models.models.filter((model) => connectedProviderIds.has(model.provider));
  const decisionModels = models.decisionModels?.filter((model) => connectedProviderIds.has(model.provider));
  const defaultModel = available.some((model) => model.id === models.default)
    ? models.default
    : available[0]?.id ?? "";

  return { ...models, models: available, ...(decisionModels ? { decisionModels } : {}), default: defaultModel };
}

export function reconcileSelectedModel(selected: string, models: ModelsInfo): string {
  if (models.models.some((model) => model.id === selected)) return selected;
  if (models.models.some((model) => model.id === models.default)) return models.default;
  return models.models[0]?.id ?? "";
}
