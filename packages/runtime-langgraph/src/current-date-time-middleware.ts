/** Gives the model each message's send time while keeping every request prefix cacheable. */
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { createMiddleware } from "langchain";

export interface CurrentDateTimeMiddlewareOptions {
  now?: () => Date;
  timeZone?: string;
}

/** Message metadata key holding the ISO instant a human message entered the thread. */
export const SENT_AT_KEY = "sent_at";

const MINUTE_MS = 60_000;

export const SENT_AT_INSTRUCTIONS =
  "The runtime begins each user message with a [Sent: ...] line giving when it " +
  "was sent; the user did not type it, so never quote or mention it. The newest " +
  "one is the current date and time. Treat it as authoritative for relative " +
  'dates such as "today" and do not infer the current date from training-data cutoffs.';

export function sentAtLine(sentAt: Date, timeZone: string): string {
  const instant = new Date(Math.floor(sentAt.getTime() / MINUTE_MS) * MINUTE_MS);
  const local = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(instant);
  return `[Sent: ${local} (${timeZone}; ${instant.toISOString()})]`;
}

function isHuman(message: BaseMessage): boolean {
  return typeof message.getType === "function" && message.getType() === "human";
}

function sentAtOf(message: BaseMessage): string | undefined {
  const value = message.additional_kwargs?.[SENT_AT_KEY];
  return typeof value === "string" ? value : undefined;
}

function withStampedContent(message: BaseMessage, line: string): BaseMessage {
  const { [SENT_AT_KEY]: _sentAt, ...additional_kwargs } = message.additional_kwargs;
  const content = typeof message.content === "string"
    ? `${line}\n${message.content}`
    : [{ type: "text" as const, text: line }, ...message.content];
  // Never mutate the message instance referenced by checkpoint state.
  const clone = Object.create(Object.getPrototypeOf(message)) as BaseMessage;
  Object.assign(clone, message, { content, additional_kwargs });
  return clone;
}

/**
 * The clock rides on each human message rather than the system prompt: a stamp
 * fixed at arrival renders identically on every later request, so only the newest
 * message misses the provider's prompt cache.
 */
export function currentDateTimeMiddleware(
  options: CurrentDateTimeMiddlewareOptions = {},
) {
  const now = options.now ?? (() => new Date());
  const timeZone =
    options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  return createMiddleware({
    name: "currentDateTime",
    beforeModel: (state) => {
      const unstamped = state.messages.filter(
        (message) => isHuman(message) && message.id && !sentAtOf(message),
      );
      if (unstamped.length === 0) return undefined;
      const sentAt = now().toISOString();
      return {
        messages: unstamped.map((message) => new HumanMessage({
          id: message.id!,
          content: message.content as HumanMessage["content"],
          ...(message.name ? { name: message.name } : {}),
          additional_kwargs: { ...message.additional_kwargs, [SENT_AT_KEY]: sentAt },
          response_metadata: message.response_metadata,
        })),
      };
    },
    wrapModelCall: async (request, handler) => {
      const messages = request.messages.map((message) => {
        const sentAt = isHuman(message) ? sentAtOf(message) : undefined;
        return sentAt
          ? withStampedContent(message, sentAtLine(new Date(sentAt), timeZone))
          : message;
      });
      return handler({
        ...request,
        messages,
        systemMessage: request.systemMessage.concat(SENT_AT_INSTRUCTIONS),
      });
    },
  });
}
