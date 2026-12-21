import { PROTOCOL_VERSION } from "@pizza-bot/core";

const TIMEOUT_MS = 3_000;

/**
 * Throws when a Pizza Bot server speaks another protocol version. Anything else, such as
 * an unreachable server or a rejected token, is left for the first turn to report.
 */
export async function assertServerVersion(
  baseUrl: string,
  apiToken?: string,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  let identity: { service?: unknown; protocolVersion?: unknown };
  try {
    const response = await doFetch(`${baseUrl.replace(/\/+$/, "")}/`, {
      headers: { accept: "application/json", ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return;
    identity = ((await response.json()) ?? {}) as typeof identity;
  } catch {
    return;
  }
  if (identity.service !== "pizza-bot" || identity.protocolVersion === PROTOCOL_VERSION) return;
  const found = String(identity.protocolVersion ?? "unknown");
  throw new Error(
    `the server at ${baseUrl} uses protocol version ${found}, but this CLI needs ${PROTOCOL_VERSION}. ` +
      "Upgrade the older of the two.",
  );
}
