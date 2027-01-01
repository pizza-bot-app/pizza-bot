/** Decides whether a request may carry a pasted provider key. */
import type { Context } from "hono";
import { isIP } from "node:net";

/**
 * Where pasted keys go: `server` saves them in the data root, `desktop` leaves them to the
 * desktop app's encrypted store, and `off` accepts only environment references.
 */
export type KeyStorage = "server" | "desktop" | "off";

export function resolveKeyStorage(value: string | undefined): KeyStorage {
  const setting = value?.trim() || "server";
  if (setting === "server" || setting === "desktop" || setting === "off") return setting;
  throw new Error(`PIZZA_KEY_STORAGE must be "server", "desktop", or "off", not "${setting}"`);
}

/**
 * TLS usually ends at a proxy, so the page's origin and the forwarded protocol stand in for
 * it. This protects a user from sending a key in the clear; it is not access control.
 */
export function arrivedPrivately(c: Context): boolean {
  const origin = c.req.header("origin");
  const forwarded = c.req.header("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
  if (forwarded === "https") return true;
  // The desktop app refuses remote backends that are not HTTPS.
  if (origin?.startsWith("https://") || origin?.startsWith("app://")) return true;
  if (origin !== undefined) {
    return (
      URL.canParse(origin) &&
      isLoopbackHost(new URL(origin).hostname) &&
      // A local page can still be talking to a server across the network.
      isLoopbackHost(new URL(c.req.url).hostname)
    );
  }
  if (forwarded !== undefined || c.req.header("x-forwarded-for") !== undefined) return false;
  const peer = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;
  return peer !== undefined && isLoopbackHost(peer.replace(/^::ffff:/, ""));
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  return isIP(normalized) === 4 && normalized.split(".", 1)[0] === "127";
}
