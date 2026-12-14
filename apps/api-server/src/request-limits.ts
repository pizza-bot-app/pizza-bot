import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";

const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
export type RequestBodyLimit = number | ((method: string, path: string) => number | null);

export function multipartRequestLimit(maxFileBytes: number): number {
  return maxFileBytes + MULTIPART_OVERHEAD_BYTES;
}

export function limitMultipartBody(maxFileBytes: number) {
  return bodyLimit({
    maxSize: multipartRequestLimit(maxFileBytes),
    onError: (c) =>
      c.json(
        {
          error: "request_too_large",
          detail: "The upload exceeds the request size limit.",
        },
        413,
      ),
  });
}

export function limitRequestBody(maxBytes: RequestBodyLimit = MAX_REQUEST_BODY_BYTES): MiddlewareHandler {
  const limits = new Map<number, MiddlewareHandler>();
  return (c, next) => {
    const requestLimit =
      typeof maxBytes === "function"
        ? maxBytes(c.req.method, c.req.path)
        : maxBytes;
    if (requestLimit === null) {
      return next();
    }
    let limit = limits.get(requestLimit);
    if (!limit) {
      limit = bodyLimit({
        maxSize: requestLimit,
        onError: (context) =>
          context.json(
            {
              error: "request_too_large",
              detail: "The request exceeds the size limit.",
            },
            413,
          ),
      });
      limits.set(requestLimit, limit);
    }
    return limit(c, next);
  };
}
