/** Small parsing and error helpers shared by the provider adapters. */

export function positiveInteger(value: unknown): number | undefined {
  // Number(true) is 1, which would read a boolean flag as a token limit.
  if (typeof value === "boolean") return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * LangChain chat-model defaults (4096 on `@langchain/aws`) can be exhausted by
 * adaptive thinking before any visible content, so keep 8192 unless set.
 */
export function resolveMaxTokens(explicit?: number): number {
  if (typeof explicit === "number" && explicit > 0) return explicit;
  const env = Number(process.env.PIZZA_MAX_TOKENS);
  return Number.isFinite(env) && env > 0 ? env : 8192;
}

export function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  // `@langchain/google`'s RequestError carries `statusCode`.
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  if (typeof status === "number") return status;
  return typeof statusCode === "number" ? statusCode : undefined;
}

export type ProviderBuildErrorCode = "AUTH_EXPIRED" | "RATE_LIMIT";

/** A model-build failure carrying the recovery code; `name` identifies the provider. */
export class ProviderBuildError extends Error {
  constructor(
    name: string,
    message: string,
    readonly code: ProviderBuildErrorCode,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = name;
  }
}
