/** Words thrown tool failures for the model; LangChain's middleware does the catching. */
import { toolErrorMiddleware, ToolInvocationError } from "langchain";
import { classifyError } from "@pizza-bot/core";

const RATE_LIMIT_GUIDANCE =
  "The tool's source is rate-limited. Retry this tool at most once. If it is " +
  "still unavailable, stop using this source for this run and return verified " +
  "partial results with a clear coverage disclaimer.";

/**
 * Deliberately does not blame the arguments: a tool fails just as often on
 * credentials or configuration, and telling the model to fix arguments that were
 * already correct sends it into identical retries.
 */
const FAILURE_GUIDANCE =
  "If the error names something to fix — arguments, credentials, or configuration " +
  "— apply it and try again. Otherwise stop calling this tool for this run and " +
  "tell the user what failed and what would unblock it.";

/**
 * Without this, a failure that crosses any `wrapToolCall` middleware ends the run
 * instead of reaching the model (langchainjs#12143).
 */
export function toolErrorRecoveryMiddleware() {
  return toolErrorMiddleware({
    onError: (error, { toolCall }) => {
      const guidance =
        toolErrorCode(error) === "RATE_LIMIT" ? RATE_LIMIT_GUIDANCE : FAILURE_GUIDANCE;
      return `Error running tool "${toolCall.name}": ${toolErrorDetail(error)}\n${guidance}`;
    },
  });
}

/** `ToolInvocationError`'s own message embeds a stack trace with host paths (langchainjs#11828). */
function toolErrorDetail(error: unknown): string {
  let current = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof ToolInvocationError) return current.toolError.message;
    seen.add(current);
    current = current.cause;
  }
  return error instanceof Error ? error.message : String(error);
}

function toolErrorCode(error: unknown) {
  let current = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (classifyError(current) === "RATE_LIMIT" || httpStatusOf(current) === 429) {
      return "RATE_LIMIT";
    }
    current =
      current instanceof ToolInvocationError
        ? current.toolError
        : (current as { cause?: unknown }).cause;
  }
  return classifyError(toolErrorDetail(error));
}

function httpStatusOf(error: object): number | undefined {
  const value = error as { status?: unknown; statusCode?: unknown };
  const status = value.status ?? value.statusCode;
  return typeof status === "number" ? status : undefined;
}
