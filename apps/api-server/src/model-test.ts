import { classifyError, type ErrorCode } from "@pizza-bot/core";
import { createRedactor, secretsFromEnv } from "@pizza-bot/logging";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

export type ModelTestResult = { ok: true } | { ok: false; code: ErrorCode; message: string };

/** Long enough for a local server to load a model into memory. */
const TEST_TIMEOUT_MS = 90_000;
const MAX_MESSAGE_LENGTH = 400;

export async function testModelConnection(
  build: () => Promise<BaseChatModel>,
  {
    signal,
    secrets = [],
    timeoutMs = TEST_TIMEOUT_MS,
  }: { signal?: AbortSignal; secrets?: readonly string[]; timeoutMs?: number } = {},
): Promise<ModelTestResult> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const model = await build();
    await model.invoke("Reply with the single word OK.", {
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    return { ok: true };
  } catch (error) {
    if (deadline.aborted) {
      return { ok: false, code: "TIMEOUT", message: "The model did not answer in time." };
    }
    // Built per test: the process-wide redactor misses keys added since startup.
    const redactor = createRedactor([...secrets, ...secretsFromEnv(process.env)]);
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: codeFromStatus(error) ?? classifyError(error),
      message: redactor.text(withoutLangChainLink(message)).slice(0, MAX_MESSAGE_LENGTH),
    };
  }
}

/** LangChain appends a link for developers, which does not help someone entering a key. */
function withoutLangChainLink(message: string): string {
  const link = message.lastIndexOf("Troubleshooting URL: ");
  return link === -1 ? message : message.slice(0, link).trimEnd();
}

/** Providers word rejections differently, but their SDK errors carry the HTTP status. */
function codeFromStatus(error: unknown): ErrorCode | undefined {
  const { status, $metadata } = (error ?? {}) as {
    status?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  switch (status ?? $metadata?.httpStatusCode) {
    case 401:
    case 403:
      return "AUTH_EXPIRED";
    case 404:
      return "MODEL_UNAVAILABLE";
    case 429:
      return "RATE_LIMIT";
    default:
      return undefined;
  }
}
