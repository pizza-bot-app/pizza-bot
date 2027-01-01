/** Saved secret fields contain `${ENV_REF}` names, never plaintext values. */
export interface SavedProviderConfig {
  method: string;
  values: Record<string, string>;
}

const ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/** A secret field may only be persisted as a `${NAME}` reference, never a raw value. */
export function isEnvReference(value: string): boolean {
  return ENV_REFERENCE.test(value);
}

export function envReferenceName(value: string): string | undefined {
  return isEnvReference(value) ? value.slice(2, -1) : undefined;
}

/** Names generated for keys a user typed, as opposed to variables they exported. */
export function isStoredKeyName(name: string): boolean {
  // Windows ignores case when it reads an environment variable.
  return /^PIZZA_SECRET_[A-Za-z0-9_]+$/i.test(name);
}

export function storedKeyName(providerId: string, fieldKey: string): string {
  const sanitize = (part: string) => part.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  return `PIZZA_SECRET_${sanitize(providerId)}_${sanitize(fieldKey)}`;
}

export interface ProviderConfigPort {
  getConfig(providerId: string): SavedProviderConfig | undefined;
  listConfigs(): Record<string, SavedProviderConfig>;
  setConfig(providerId: string, config: SavedProviderConfig): void;
  removeConfig(providerId: string): void;
  getDefaultModel(): string | undefined;
  setDefaultModel(qualified: string | null): void;
  /**
   * The model automatic selection last resolved to. Remembering it keeps a
   * degraded catalog from re-pointing scheduled runs at a different model.
   */
  getAutomaticModel(): string | undefined;
  setAutomaticModel(qualified: string | null): void;
}
