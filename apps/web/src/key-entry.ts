/** What a provider's secret field accepts, which depends on where the app runs. */
import type { ProviderView } from "@/api-client";
import { resolveApiBase } from "./api-config.js";

/**
 * `desktop` saves keys in the desktop app's encrypted store, `server` on the connected server.
 * `insecure` would send a key unencrypted, and `reference` is a server that turned keys off.
 */
export type KeyEntry = "desktop" | "server" | "insecure" | "reference";

export function keyEntryFor(provider: Pick<ProviderView, "acceptsKeys">): KeyEntry {
  if (typeof window !== "undefined" && window.__PIZZA_SECRETS__ !== undefined) return "desktop";
  if (!provider.acceptsKeys) return "reference";
  return typeof window === "undefined" || travelsPrivately(resolveApiBase(), window.location.href)
    ? "server"
    : "insecure";
}

export function travelsPrivately(apiBase: string, page: string): boolean {
  if (!URL.canParse(apiBase, page)) return false;
  return [new URL(apiBase, page), new URL(page)].every(
    ({ protocol, hostname }) =>
      protocol !== "http:" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      /^127(\.\d{1,3}){3}$/.test(hostname),
  );
}
