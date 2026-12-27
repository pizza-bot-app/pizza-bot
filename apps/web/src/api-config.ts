import { Client } from "@langchain/langgraph-sdk";

// Electron injects preload values. Static deployments can replace
// public/pizza-config.js at deploy time without rebuilding the renderer.
export function resolveApiBase(): string {
  const browser = typeof window !== "undefined" ? window : undefined;
  const injected = browser?.__PIZZA_API_BASE__ ?? browser?.__PIZZA_CONFIG__?.apiBase;
  if (injected && injected.length > 0) {
    return new URL(injected, browser?.location.origin ?? "http://localhost").toString().replace(/\/$/, "");
  }
  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  return new URL("/api", origin).toString().replace(/\/$/, "");
}

export function resolveApiHeaders(): Record<string, string> {
  const browser = typeof window !== "undefined" ? window : undefined;
  const token = (
    browser?.__PIZZA_API_TOKEN__ ??
    browser?.__PIZZA_CONFIG__?.apiToken
  )?.trim();
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** Safari before 17.4 has no `AbortSignal.any`. */
function eitherSignal(first: AbortSignal, second: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([first, second]);
  const controller = new AbortController();
  for (const signal of [first, second]) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", () => controller.abort(signal.reason), { signal: controller.signal });
  }
  return controller.signal;
}

/** A client whose requests also end when `owner` aborts, so a store can free its sockets at once. */
export function ownedClient(owner: AbortSignal, apiUrl: string, defaultHeaders: Record<string, string>): Client {
  return new Client({
    apiUrl,
    defaultHeaders,
    callerOptions: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        fetch(input, { ...init, signal: init?.signal ? eitherSignal(init.signal, owner) : owner }),
    },
    // The SDK shares an in-flight read across every Client with the same URL and
    // headers unless a request hook is set; joining a released client's read
    // would inherit its abort.
    onRequest: (_url, init) => init,
  });
}
