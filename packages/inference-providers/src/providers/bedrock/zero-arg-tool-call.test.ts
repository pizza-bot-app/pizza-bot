import { describe, expect, it } from "vitest";
import { ChatBedrockConverse } from "@langchain/aws";
import { HumanMessage, type AIMessageChunk } from "@langchain/core/messages";

// Bedrock emits no argument delta for a zero-argument tool; this pins that
// @langchain/aws still assembles it as a valid call rather than an invalid one.
const TOOL_USE = { toolUseId: "tooluse_1", name: "get_my_personal_details" };

function modelWith(send: (command: unknown) => Promise<unknown>, streaming = false) {
  const model = new ChatBedrockConverse({
    model: "global.anthropic.claude-sonnet-5",
    region: "us-east-1",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    streaming,
  });
  (model as unknown as { client: unknown }).client = { send };
  return model;
}

const streamResponse = async () => ({
  stream: (async function* () {
    yield { messageStart: { role: "assistant" } };
    yield { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: TOOL_USE } } };
    yield { contentBlockStop: { contentBlockIndex: 0 } };
    yield { messageStop: { stopReason: "tool_use" } };
  })(),
});

const expectedCall = {
  type: "tool_call",
  id: "tooluse_1",
  name: "get_my_personal_details",
  args: {},
};

describe("Bedrock zero-argument tool calls", () => {
  it("assembles a streamed call with no argument delta as a valid tool call", async () => {
    let message: AIMessageChunk | undefined;
    for await (const chunk of await modelWith(streamResponse).stream([new HumanMessage("who am I?")])) {
      message = message ? message.concat(chunk) : chunk;
    }

    expect(message?.tool_calls).toEqual([expectedCall]);
    expect(message?.invalid_tool_calls ?? []).toEqual([]);
  });

  it("keeps the call valid when invoke aggregates the stream", async () => {
    const message = await modelWith(streamResponse, true).invoke([new HumanMessage("who am I?")]);

    expect(message.tool_calls).toEqual([expectedCall]);
    expect(message.invalid_tool_calls ?? []).toEqual([]);
  });

  it("keeps a non-streaming empty-input tool use valid", async () => {
    const message = await modelWith(async () => ({
      output: {
        message: { role: "assistant", content: [{ toolUse: { ...TOOL_USE, input: {} } }] },
      },
      stopReason: "tool_use",
    })).invoke([new HumanMessage("who am I?")]);

    expect(message.tool_calls).toEqual([expectedCall]);
    expect(message.invalid_tool_calls ?? []).toEqual([]);
  });
});
