import { AIMessage, type BaseMessage } from "@langchain/core/messages";

interface GoogleToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  thoughtSignature?: string;
}

interface GoogleFunctionCallBlock {
  type: "functionCall";
  functionCall: {
    id?: string;
    name: string;
    args: Record<string, unknown>;
  };
  thoughtSignature?: string;
}

/**
 * Google requires thought signatures to be replayed unchanged with function
 * calls. LangChain's v1 message converter currently omits that provider field.
 */
export function prepareGoogleMessages(messages: BaseMessage[]): BaseMessage[] {
  return messages.map((message) => {
    if (!AIMessage.isInstance(message) || !message.tool_calls?.length) {
      return message;
    }

    const toolCalls = message.tool_calls.map((toolCall, index) => {
      const contentCall = findContentToolCall(message.content, toolCall.id, index);
      const thoughtSignature =
        googleString(toolCall, "thoughtSignature") ??
        googleString(contentCall, "thoughtSignature");
      return {
        ...toolCall,
        ...(thoughtSignature ? { thoughtSignature } : {}),
      } satisfies GoogleToolCall;
    });
    if (!toolCalls.some((toolCall) => toolCall.thoughtSignature)) return message;

    const content = visibleGoogleContent(message.content);
    for (const toolCall of toolCalls) {
      content.push({
        type: "functionCall",
        functionCall: {
          ...googleProviderToolCallId(toolCall.id),
          name: toolCall.name,
          args: toolCall.args,
        },
        ...(toolCall.thoughtSignature
          ? { thoughtSignature: toolCall.thoughtSignature }
          : {}),
      } satisfies GoogleFunctionCallBlock);
    }

    const responseMetadata = { ...message.response_metadata };
    delete responseMetadata.output_version;
    return new AIMessage({
      ...(message.id ? { id: message.id } : {}),
      ...(message.name ? { name: message.name } : {}),
      content,
      tool_calls: toolCalls,
      additional_kwargs: { ...message.additional_kwargs },
      response_metadata: responseMetadata,
      ...(message.usage_metadata
        ? { usage_metadata: message.usage_metadata }
        : {}),
    });
  });
}

function visibleGoogleContent(
  content: BaseMessage["content"],
): Array<Record<string, unknown> & { type: string }> {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  return content.filter((part) => {
    return ![
      "functionCall",
      "tool_call",
      "tool_call_chunk",
      "reasoning",
    ].includes(part.type);
  }) as Array<Record<string, unknown> & { type: string }>;
}

function findContentToolCall(
  content: BaseMessage["content"],
  id: string | undefined,
  index: number,
): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  const calls = content.filter((part) =>
    ["functionCall", "tool_call", "tool_call_chunk"].includes(part.type)
  ) as Array<Record<string, unknown>>;
  return calls.find((part) => id !== undefined && part.id === id) ?? calls[index];
}

function googleProviderToolCallId(id: string | undefined): { id?: string } {
  return id && !id.startsWith("lc-tool-call-") ? { id } : {};
}

function googleString(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field ? field : undefined;
}
