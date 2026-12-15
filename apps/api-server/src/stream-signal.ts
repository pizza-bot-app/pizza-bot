import type { StreamingApi } from "hono/utils/stream";

/**
 * Aborts when the client goes away. The request signal and a cancelled response
 * body can each fire without the other.
 */
export function streamSignal(request: Request, stream: StreamingApi): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });
  stream.onAbort(abort);
  return controller.signal;
}
