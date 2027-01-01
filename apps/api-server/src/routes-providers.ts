import { Hono } from "hono";
import {
  envReferenceName,
  isStoredKeyName,
  type ProviderAuthMethod,
  storedKeyName,
  type SavedProviderConfig,
} from "@pizza-bot/core";
import { addLogSecrets, redactDiagnosticText } from "@pizza-bot/logging";
import type { AgentHost } from "./agent-host.js";
import { arrivedPrivately, type KeyStorage } from "./key-entry.js";
import { readJsonObject } from "./request-body.js";

// Password values are never returned to clients. This sentinel retains a stored
// reference without requiring the client to read and resubmit it.
const SECRET_UNCHANGED = "__unchanged__";
const MAX_KEY_LENGTH = 8_192;

type RedactedValue = { hasValue: boolean; available?: boolean } | string;

interface ProviderView {
  id: string;
  label: string;
  configurable: boolean;
  availableWithoutConfig: boolean;
  authSchema?: readonly ProviderAuthMethod[];
  config?: { method: string; values: Record<string, RedactedValue> };
  /** A key may be sent as typed, over HTTPS or from this machine. */
  acceptsKeys: boolean;
}

function secretKeys(authSchema?: readonly ProviderAuthMethod[]): Set<string> {
  const keys = new Set<string>();
  for (const method of authSchema ?? []) {
    for (const field of method.fields) if (field.type === "password") keys.add(field.key);
  }
  return keys;
}

/** Their saved values name host resources, so they are served only by the options route. */
function dynamicOptionKeys(authSchema?: readonly ProviderAuthMethod[]): Set<string> {
  const keys = new Set<string>();
  for (const method of authSchema ?? []) {
    for (const field of method.fields) if (field.optionsSource === "dynamic") keys.add(field.key);
  }
  return keys;
}

export function providerRoutes(host: AgentHost, keyStorage: KeyStorage = "server"): Hono {
  const app = new Hono();

  app.get("/providers", async (c) => {
    const providers = await host.listProviders();
    const saved = host.providerConfigs.listConfigs();
    const views: ProviderView[] = providers.map((p) => {
      const config = saved[p.id];
      const secrets = secretKeys(p.authSchema);
      const dynamic = dynamicOptionKeys(p.authSchema);
      return {
        id: p.id,
        label: p.label,
        configurable: p.configurable,
        availableWithoutConfig: p.availableWithoutConfig,
        acceptsKeys: keyStorage === "server",
        ...(p.authSchema ? { authSchema: p.authSchema } : {}),
        ...(config
          ? {
              config: {
                method: config.method,
                values: redactValues(config.values, secrets, dynamic),
              },
            }
          : {}),
      };
    });
    return c.json({ providers: views });
  });

  // Keep literal routes before /providers/:id.
  app.get("/providers/default", (c) => {
    return c.json({ default: host.providerConfigs.getDefaultModel() ?? null });
  });

  app.put("/providers/default", async (c) => {
    const raw = (await readJsonObject(c)) as { default?: unknown };
    if (raw.default !== null && typeof raw.default !== "string") {
      return c.json({ error: "Body must be { default: string | null }." }, 400);
    }
    try {
      await host.setDefaultModel(raw.default);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    return c.json({ default: host.providerConfigs.getDefaultModel() ?? null });
  });

  app.get("/providers/:id/fields/:key/options", async (c) => {
    const id = c.req.param("id");
    const key = c.req.param("key");
    const options = await host.providerFieldOptions(id, key);
    if (!options) return c.json({ error: `No dynamic options for "${id}" field "${key}".` }, 404);
    const saved = host.providerConfigs.getConfig(id)?.values[key];
    return c.json({ options, ...(saved ? { selected: saved } : {}) });
  });

  app.put("/providers/:id", async (c) => {
    const id = c.req.param("id");
    const providers = await host.listProviders();
    const provider = providers.find((p) => p.id === id);
    if (!provider) return c.json({ error: `Unknown provider "${id}".` }, 404);

    const raw = (await readJsonObject(c)) as {
      method?: unknown;
      values?: unknown;
    };
    if (typeof raw.method !== "string" || !raw.values || typeof raw.values !== "object") {
      return c.json({ error: "Body must be { method: string, values: object }." }, 400);
    }
    const incoming = raw.values as Record<string, unknown>;
    const method = provider.authSchema?.find((candidate) => candidate.id === raw.method);
    if (provider.authSchema && !method) {
      return c.json({ error: `Unknown configuration method "${raw.method}".` }, 400);
    }
    const secrets = secretKeys(provider.authSchema);
    const existing = host.providerConfigs.getConfig(id);

    const values: Record<string, string> = {};
    const pasted: Record<string, string> = {};
    let reusesSecret = false;
    for (const [key, value] of Object.entries(incoming)) {
      if (typeof value !== "string") continue;
      if (!secrets.has(key)) {
        // Every field expands references, so an address could otherwise carry a saved key away.
        if (value.includes("${PIZZA_SECRET_")) {
          return c.json({ error: `"${key}" cannot refer to a saved key.` }, 400);
        }
        values[key] = value;
        continue;
      }
      if (value === SECRET_UNCHANGED) {
        const prior = existing?.values[key];
        if (prior === undefined) continue;
        values[key] = prior;
        reusesSecret ||= prior !== "";
        continue;
      }
      const typed = value.trim();
      const reference = envReferenceName(typed);
      // Otherwise naming a saved key would be a way to send it to another address.
      if (reference !== undefined && isStoredKeyName(reference) && keyStorage !== "desktop") {
        return c.json({ error: `"${reference}" is reserved for saved keys. Enter the key itself.` }, 400);
      }
      // An empty value is the absence of a credential: an endpoint that authenticates
      // nobody has nothing to store.
      if (typed === "" || reference !== undefined) {
        values[key] = typed;
        continue;
      }
      const problem = pastedKeyProblem(typed, keyStorage, () => arrivedPrivately(c));
      if (problem) return c.json({ error: problem }, 400);
      const name = storedKeyName(id, key);
      pasted[name] = typed;
      values[key] = `\${${name}}`;
    }
    const moved = method?.fields.find(
      (field) =>
        field.receivesSecrets &&
        (values[field.key] ?? field.default ?? "").trim() !==
          (existing?.values[field.key] ?? field.default ?? "").trim(),
    );
    if (reusesSecret && moved) {
      return c.json({ error: `Enter the key again, because ${moved.label} changed.` }, 400);
    }
    const missing = method?.fields.find(
      (field) => field.required && !values[field.key]?.trim(),
    );
    if (missing) {
      return c.json({ error: `Required field "${missing.label}" is missing.` }, 400);
    }

    const config: SavedProviderConfig = { method: raw.method, values };
    const names = Object.keys(pasted);
    const storedBefore = Object.fromEntries(names.map((name) => [name, host.providerKeys.get(name) ?? null]));
    const liveBefore = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));
    addLogSecrets(Object.values(pasted));
    try {
      if (names.length > 0) host.providerKeys.update(pasted);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
    setLiveKeys(pasted);
    // Apply live first so a config that fails to build never reaches storage.
    try {
      await host.configureProvider(id, config);
    } catch (err) {
      setLiveKeys(liveBefore);
      if (names.length > 0) host.providerKeys.update(storedBefore);
      return c.json({ error: redactDiagnosticText(err instanceof Error ? err.message : String(err)) }, 400);
    }
    host.providerConfigs.setConfig(id, config);
    forgetKeys(host, id, [...secrets], values);
    return c.json({
      id,
      config: {
        method: config.method,
        values: redactValues(config.values, secrets, dynamicOptionKeys(provider.authSchema)),
      },
    });
  });

  app.delete("/providers/:id", async (c) => {
    const id = c.req.param("id");
    const provider = (await host.listProviders()).find((candidate) => candidate.id === id);
    forgetKeys(host, id, [...secretKeys(provider?.authSchema)]);
    await host.removeProviderConfig(id);
    return c.json({ ok: true });
  });

  return app;
}

/** Deletes saved keys for these fields, except any the config still refers to. */
function forgetKeys(
  host: AgentHost,
  providerId: string,
  fields: readonly string[],
  keep: Readonly<Record<string, string>> = {},
): void {
  const unused = fields
    .filter((field) => keep[field] !== `\${${storedKeyName(providerId, field)}}`)
    .map((field) => storedKeyName(providerId, field))
    .filter((name) => host.providerKeys.get(name) !== undefined);
  if (unused.length === 0) return;
  host.providerKeys.update(Object.fromEntries(unused.map((name) => [name, null])));
  setLiveKeys(Object.fromEntries(unused.map((name) => [name, null])));
}

function setLiveKeys(keys: Readonly<Record<string, string | null>>): void {
  for (const [name, value] of Object.entries(keys)) {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
}

function pastedKeyProblem(
  value: string,
  keyStorage: KeyStorage,
  isPrivate: () => boolean,
): string | undefined {
  if (keyStorage !== "server") {
    return "This server accepts only an environment variable here, such as ${MY_API_KEY}.";
  }
  if (!isPrivate()) {
    return "To paste a key, open Pizza Bot over HTTPS or on the computer it runs on. Otherwise, use an environment variable such as ${MY_API_KEY}.";
  }
  if (value.startsWith("${") || /[\s\p{Cc}]/u.test(value) || value.length > MAX_KEY_LENGTH) {
    return "That does not look like a key. Check for spaces or missing characters.";
  }
  return undefined;
}

function redactValues(
  values: Record<string, string>,
  secrets: Set<string>,
  dynamic: Set<string>,
): Record<string, RedactedValue> {
  const out: Record<string, RedactedValue> = {};
  for (const [key, value] of Object.entries(values)) {
    if (dynamic.has(key)) {
      out[key] = { hasValue: value.length > 0 };
      continue;
    }
    if (!secrets.has(key)) {
      out[key] = value;
      continue;
    }
    const envName = envReferenceName(value);
    out[key] = {
      hasValue: value.length > 0,
      available: envName !== undefined && Boolean(process.env[envName]),
    };
  }
  return out;
}
