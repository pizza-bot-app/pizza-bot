import { afterEach, describe, expect, it, vi } from "vitest";
import { ownedClient, resolveApiBase, resolveApiHeaders } from "./api-config.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser API runtime configuration", () => {
  it("reads a deploy-time API token without putting it in the URL", () => {
    vi.stubGlobal("window", {
      location: { origin: "https://app.example" },
      __PIZZA_CONFIG__: {
        apiBase: "https://api.example",
        apiToken: " browser-secret ",
      },
    });

    expect(resolveApiBase()).toBe("https://api.example");
    expect(resolveApiHeaders()).toEqual({ authorization: "Bearer browser-secret" });
  });

  it("prefers Electron preload credentials over browser runtime configuration", () => {
    vi.stubGlobal("window", {
      location: { origin: "file://" },
      __PIZZA_API_TOKEN__: "sidecar-secret",
      __PIZZA_CONFIG__: { apiToken: "browser-secret" },
    });

    expect(resolveApiHeaders()).toEqual({ authorization: "Bearer sidecar-secret" });
  });

  it("omits authorization when no non-empty token is configured", () => {
    vi.stubGlobal("window", {
      location: { origin: "https://app.example" },
      __PIZZA_CONFIG__: { apiToken: "  " },
    });

    expect(resolveApiHeaders()).toEqual({});
  });
});

describe("ownedClient", () => {
  it("does not join a released client's in-flight read", async () => {
    const fetches: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      const signal = init!.signal!;
      fetches.push(signal);
      return new Promise<Response>((resolve, reject) => {
        if (signal.aborted) reject(signal.reason as Error);
        signal.addEventListener("abort", () => reject(signal.reason as Error));
        setTimeout(() => resolve(Response.json({ values: {} })), 0);
      });
    });
    const released = new AbortController();
    const first = ownedClient(released.signal, "http://x", {})
      .threads.getState("t")
      .catch((error: unknown) => error);
    const second = ownedClient(new AbortController().signal, "http://x", {}).threads.getState("t");
    released.abort();

    await expect(second).resolves.toEqual({ values: {} });
    expect(await first).toBeInstanceOf(Error);
    expect(fetches).toHaveLength(2);
  });
});
