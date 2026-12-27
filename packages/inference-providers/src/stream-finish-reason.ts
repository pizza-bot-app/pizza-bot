import { AIMessageChunk } from "@langchain/core/messages";
import type { ChatGenerationChunk } from "@langchain/core/outputs";

const FINISH_KEYS = ["finish_reason", "normalized_finish_reason"] as const;

/**
 * Chat Completions-style integrations report the finish reason only in
 * `generationInfo`, which core's streamed aggregation leaves off the message the
 * agent receives; the runtime reads the output-limit stop from `response_metadata`.
 */
export function withFinishReasonOnMessage(chunk: ChatGenerationChunk): ChatGenerationChunk {
  const info = chunk.generationInfo;
  const message = chunk.message;
  if (!info || !AIMessageChunk.isInstance(message)) return chunk;
  const missing = FINISH_KEYS.filter((key) => typeof info[key] === "string" && message.response_metadata[key] === undefined);
  if (missing.length === 0) return chunk;
  message.response_metadata = {
    ...message.response_metadata,
    ...Object.fromEntries(missing.map((key) => [key, info[key]])),
  };
  return chunk;
}
