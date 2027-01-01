import { classifyError, type ErrorCode } from "@pizza-bot/core";
import { redactDiagnosticText } from "@pizza-bot/logging";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

export type ModelTestResult = { ok: true } | { ok: false; code: ErrorCode; message: string };

/** Long enough for a local server to load a model into memory. */
const TEST_TIMEOUT_MS = 90_000;
const MAX_MESSAGE_LENGTH = 400;

export async function testModelConnection(
  build: () => Promise<BaseChatModel>,
  signal?: AbortSignal,
  timeoutMs = TEST_TIMEOUT_MS,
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
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: codeFromStatus(error) ?? classifyError(error),
      message: redactDiagnosticText(withoutLangChainLink(message)).slice(0, MAX_MESSAGE_LENGTH),
    };
  }
}

/** LangChain appends a link for developers, which does not help someone entering a key. */
function withoutLangChainLink(message: string): string {
  return message.replace(/\s*Troubleshooting URL: \S+\s*$/, "");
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
