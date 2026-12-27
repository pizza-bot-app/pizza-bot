import { describe, expect, it, vi } from "vitest";
import {
  AIMessage,
  HumanMessage,
  RemoveMessage,
  SystemMessage,
  type AIMessageFields,
  type BaseMessage,
} from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { createSubAgent } from "deepagents";
import { BLANK_TURN_CHANNEL } from "@pizza-bot/core";
import {
  OUTPUT_TRUNCATION_NOTICE,
  blankTurnMiddleware,
  blankTurnReason,
  MAX_CUT_OFF_RETRIES,
  outputTruncationMiddleware,
  toolCallCutOffInstruction,
  withCutOffToolCallsInvalid,
} from "./output-truncation-middleware.js";
import { AIMessageChunk } from "@langchain/core/messages";

interface TestRequest {
  messages: BaseMessage[];
}

type Handler = (request: TestRequest) => Promise<AIMessage>;

function wrap() {
  const middleware = outputTruncationMiddleware() as unknown as {
    wrapModelCall: (
      request: TestRequest,
      handler: Handler,
    ) => Promise<AIMessage>;
  };
  return middleware.wrapModelCall;
}

function message(content: string, finishReason: string): AIMessage {
  return new AIMessage({
    content,
    response_metadata: { finish_reason: finishReason },
  });
}

class ReasoningLimitedModel extends BaseChatModel<Record<string, never>> {
  calls = 0;

  _llmType(): string {
    return "reasoning-limited";
  }

  override bindTools(): this {
    return this;
  }

  async _generate(): Promise<{
    generations: Array<{ message: AIMessage; text: string }>;
  }> {
    this.calls += 1;
    const response = new AIMessage({
      content: [{
        type: "reasoning",
        reasoning: "unfinished reasoning",
        index: 0,
      }],
      response_metadata: {
        finish_reason: "length",
        output_version: "v1",
      },
    } as unknown as AIMessageFields);
    return { generations: [{ message: response, text: "" }] };
  }
}

describe("outputTruncationMiddleware", () => {
  it("passes a completed response through unchanged", async () => {
    const response = message("complete", "stop");
    const handler = vi.fn<Handler>().mockResolvedValue(response);

    await expect(
      wrap()({ messages: [new HumanMessage("start")] }, handler),
    ).resolves.toBe(response);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("marks a length-limited string response without retrying", async () => {
    const response = message("Bedrock rate lim", "length");
    const handler = vi.fn<Handler>().mockResolvedValue(response);

    const result = await wrap()(
      { messages: [new HumanMessage("start")] },
      handler,
    );

    expect(result).not.toBe(response);
    expect(result).toBeInstanceOf(AIMessage);
    expect(result.content).toBe("Bedrock rate lim" + OUTPUT_TRUNCATION_NOTICE);
    expect(result.response_metadata).toBe(response.response_metadata);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("appends a text notice after reasoning-only array content", async () => {
    const reasoning = {
      type: "reasoning",
      reasoning: "unfinished reasoning",
      index: 0,
    };
    const response = new AIMessage({
      content: [reasoning],
      response_metadata: { finish_reason: "length", output_version: "v1" },
    } as unknown as AIMessageFields);

    const result = await wrap()(
      { messages: [new HumanMessage("start")] },
      async () => response,
    );

    expect(result.content).toEqual([
      reasoning,
      { type: "text", text: OUTPUT_TRUNCATION_NOTICE },
    ]);
    expect(result.text).toBe(OUTPUT_TRUNCATION_NOTICE);
  });

  it("preserves indexed content block order without merging blocks", async () => {
    const blocks = [
      { type: "text", text: "AAA", index: 0 },
      { type: "text", text: "BBB", index: 1 },
    ];
    const response = new AIMessage({
      content: blocks,
      response_metadata: { finish_reason: "length", output_version: "v1" },
    } as unknown as AIMessageFields);

    const result = await wrap()(
      { messages: [new HumanMessage("start")] },
      async () => response,
    );

    expect(result.content).toEqual([
      ...blocks,
      { type: "text", text: OUTPUT_TRUNCATION_NOTICE },
    ]);
    expect(result.text).toBe("AAABBB" + OUTPUT_TRUNCATION_NOTICE);
  });

  it.each([
    ["stop_reason", "max_tokens"],
    ["stopReason", "MAX-TOKENS"],
    ["finishReason", "max_output_tokens"],
  ])("recognizes provider output-limit metadata in %s", async (key, reason) => {
    const response = new AIMessage({
      content: "partial",
      response_metadata: { [key]: reason },
    });

    await expect(
      wrap()(
        { messages: [new HumanMessage("start")] },
        async () => response,
      ),
    ).resolves.toHaveProperty(
      "content",
      "partial" + OUTPUT_TRUNCATION_NOTICE,
    );
  });

  it("leaves a length-limited tool-call turn to normal agent routing", async () => {
    const response = new AIMessage({
      content: "checking",
      response_metadata: { finish_reason: "length" },
      tool_calls: [{ id: "call-1", name: "lookup", args: { id: 42 } }],
    });

    await expect(
      wrap()(
        { messages: [new HumanMessage("start")] },
        async () => response,
      ),
    ).resolves.toBe(response);
  });

  it("marks a streamed turn whose only tool call was cut off, instead of running its partial arguments", async () => {
    const response = new AIMessageChunk({ content: [], response_metadata: { finish_reason: "length" } }).concat(
      new AIMessageChunk({
        content: [],
        tool_call_chunks: [{ type: "tool_call_chunk", id: "call-1", name: "write_file", args: '{"content":"half', index: 0 }],
      }),
    );
    expect(response.tool_calls).toHaveLength(1);

    const marked = await wrap()({ messages: [new HumanMessage("start")] }, async () => response);

    expect(marked.tool_calls).toEqual([]);
    expect(marked.invalid_tool_calls).toMatchObject([{ id: "call-1", name: "write_file", args: '{"content":"half' }]);
    expect(JSON.stringify(marked.content)).toContain("OUTPUT_TRUNCATED");
  });

  it("marks reasoning-only output through the real DeepAgents worker stack", async () => {
    const model = new ReasoningLimitedModel({});
    const worker = createSubAgent({
      name: "limited-worker",
      description: "Returns a truncated response.",
      systemPrompt: "Complete the task.",
      model,
      tools: [],
      middleware: [outputTruncationMiddleware()],
    });

    const result = await worker.invoke({
      messages: [new HumanMessage("start")],
    });
    const final = result.messages.at(-1);

    expect(model.calls).toBe(1);
    expect(final).toBeInstanceOf(AIMessage);
    expect(final?.text).toBe(OUTPUT_TRUNCATION_NOTICE);
  });
});

function reasoningOnly(finishReason: string): AIMessage {
  return new AIMessage({
    content: [{ type: "reasoning", reasoning: "unfinished reasoning", index: 0 }],
    response_metadata: { finish_reason: finishReason, output_version: "v1" },
  } as unknown as AIMessageFields);
}

describe("blankTurnReason", () => {
  it("is length for a reasoning-only turn that stopped at the token limit", () => {
    expect(blankTurnReason(reasoningOnly("length"))).toBe("length");
  });

  it("recognizes Bedrock's provider-native stop reason", () => {
    const message = new AIMessage({
      content: [{ type: "reasoning", reasoning: "…", index: 0 }],
      response_metadata: { stopReason: "max_tokens" },
    } as unknown as AIMessageFields);
    expect(blankTurnReason(message)).toBe("length");
  });

  it.each([
    ["length", "length"],
    ["content_filter", "content_filter"],
    ["refusal", "content_filter"],
  ] as const)("reads a normalized_finish_reason of %s with no finish_reason", (normalized, expected) => {
    const message = new AIMessage({
      content: [],
      response_metadata: { normalized_finish_reason: normalized, output_version: "v1" },
    } as unknown as AIMessageFields);
    expect(blankTurnReason(message)).toBe(expected);
  });

  it("is content_filter for an empty reply the provider's filter blocked", () => {
    const message = new AIMessage({
      content: [],
      response_metadata: { finish_reason: "content_filter", output_version: "v1" },
    } as unknown as AIMessageFields);
    expect(blankTurnReason(message)).toBe("content_filter");
  });

  it.each(["content_filtered", "guardrail_intervened", "refusal", "SAFETY"])(
    "recognizes the %s spelling of a filtered reply",
    (stopReason) => {
      expect(blankTurnReason(new AIMessage({ content: "", response_metadata: { stopReason } }))).toBe(
        "content_filter",
      );
    },
  );

  it("is null for a filtered reply that still carries visible text", () => {
    expect(
      blankTurnReason(
        new AIMessage({ content: "I can't help with that.", response_metadata: { finish_reason: "content_filter" } }),
      ),
    ).toBeNull();
  });

  it("is null when the limit was hit but some text still reached the user", () => {
    const message = new AIMessage({
      content: [
        { type: "reasoning", reasoning: "…", index: 0 },
        { type: "text", text: "partial re", index: 1 },
      ],
      response_metadata: { finish_reason: "length" },
    } as unknown as AIMessageFields);
    expect(blankTurnReason(message)).toBeNull();
  });

  it("is null for a string reply cut short — the user still sees text", () => {
    expect(
      blankTurnReason(new AIMessage({ content: "partial", response_metadata: { finish_reason: "length" } })),
    ).toBeNull();
  });

  it("is null for a reasoning-only turn that ended normally", () => {
    expect(blankTurnReason(reasoningOnly("stop"))).toBeNull();
  });

  it("is null for a length-limited tool call, which still routes to the tool", () => {
    const message = new AIMessage({
      content: "",
      response_metadata: { finish_reason: "length" },
      tool_calls: [{ id: "call-1", name: "lookup", args: {} }],
    });
    expect(blankTurnReason(message)).toBeNull();
  });

  it("is null for anything but an AI message", () => {
    expect(blankTurnReason(new HumanMessage("hi"))).toBeNull();
    expect(blankTurnReason(undefined)).toBeNull();
  });
});

describe("blankTurnMiddleware", () => {
  interface HookState {
    messages: BaseMessage[];
    cutOffRetries?: number;
  }
  interface ModelRequestLike {
    messages: BaseMessage[];
    systemMessage: SystemMessage;
    state: { cutOffToolCalls?: string[] };
  }
  const middleware = blankTurnMiddleware() as unknown as {
    beforeAgent: () => Record<string, unknown>;
    afterModel: { canJumpTo: string[]; hook: (state: HookState) => Record<string, unknown> };
    wrapModelCall: (request: ModelRequestLike, handler: (r: ModelRequestLike) => Promise<AIMessage>) => Promise<AIMessage>;
  };
  const afterModel = (state: HookState) => middleware.afterModel.hook(state);
  const cutOffEdit = {
    type: "invalid_tool_call",
    id: "call-1",
    name: "edit_file",
    args: '{"file_path":"/report.md","old_string":"unfinished',
    error: "Failed to parse tool call arguments as JSON",
  };
  const cutOffTurn = (fields: Partial<AIMessageFields> = {}) =>
    new AIMessage({
      id: "ai-1",
      content: [{ type: "reasoning", reasoning: "" }, cutOffEdit],
      response_metadata: { finish_reason: "length", output_version: "v1" },
      ...fields,
    } as unknown as AIMessageFields);

  it("removes a cut-off tool-call turn and sends the model back", () => {
    const update = afterModel({ messages: [new HumanMessage("edit"), cutOffTurn()], cutOffRetries: 0 });

    expect(middleware.afterModel.canJumpTo).toEqual(["model"]);
    expect(update).toMatchObject({
      jumpTo: "model",
      cutOffRetries: 1,
      cutOffToolCalls: ["edit_file"],
      [BLANK_TURN_CHANNEL]: null,
    });
    const [removal] = update.messages as BaseMessage[];
    expect(RemoveMessage.isInstance(removal)).toBe(true);
    expect(removal!.id).toBe("ai-1");
  });

  it("recognizes a cut-off call carried only on invalid_tool_calls", () => {
    const turn = new AIMessage({
      id: "ai-1",
      content: "",
      response_metadata: { stop_reason: "max_tokens" },
      invalid_tool_calls: [{ id: "call-1", name: "write_file", args: '{"content":"', error: "bad json" }],
    });

    expect(afterModel({ messages: [turn] })).toMatchObject({ jumpTo: "model", cutOffToolCalls: ["write_file"] });
  });

  it(`stops retrying after ${MAX_CUT_OFF_RETRIES} attempts and shows the banner`, () => {
    const update = afterModel({ messages: [cutOffTurn()], cutOffRetries: MAX_CUT_OFF_RETRIES });

    expect(update).not.toHaveProperty("jumpTo");
    expect(update).not.toHaveProperty("messages");
    expect(update[BLANK_TURN_CHANNEL]).toBe("length");
  });

  it("shows the banner past the cap even when some text arrived with the cut-off call", () => {
    const turn = cutOffTurn({ content: [{ type: "text", text: "Editing the report." }, cutOffEdit] } as Partial<AIMessageFields>);

    expect(afterModel({ messages: [turn], cutOffRetries: MAX_CUT_OFF_RETRIES })[BLANK_TURN_CHANNEL]).toBe("length");
  });

  it.each([
    ["a cut-off reply with no tool call", new AIMessage({ id: "a", content: "partial", response_metadata: { finish_reason: "length" } })],
    [
      "an invalid tool call that did not hit the limit",
      new AIMessage({ id: "a", content: [cutOffEdit], response_metadata: { finish_reason: "stop", output_version: "v1" } } as unknown as AIMessageFields),
    ],
    [
      "a length-limited turn that still has a valid tool call",
      new AIMessage({
        id: "a",
        content: "",
        response_metadata: { finish_reason: "length" },
        tool_calls: [{ id: "call-2", name: "read_file", args: {} }],
        invalid_tool_calls: [{ id: "call-1", name: "edit_file", args: "{", error: "bad json" }],
      }),
    ],
    [
      "an empty reply the content filter blocked",
      new AIMessage({ id: "a", content: [], response_metadata: { finish_reason: "content_filter", output_version: "v1" } } as unknown as AIMessageFields),
    ],
  ])("does not retry %s", (_label, turn) => {
    const update = afterModel({ messages: [turn] });

    expect(update).not.toHaveProperty("jumpTo");
    expect(update).not.toHaveProperty("messages");
  });

  it("keeps a turn whose cut-off call was dropped beside a completed one, and tells the next model call", () => {
    const turn = new AIMessage({
      id: "a",
      content: "",
      response_metadata: { finish_reason: "length" },
      tool_calls: [{ id: "call-2", name: "ls", args: {} }],
      invalid_tool_calls: [{ id: "call-1", name: "write_file", args: '{"content":"', error: "cut off" }],
    });

    const update = afterModel({ messages: [turn], cutOffRetries: MAX_CUT_OFF_RETRIES });

    expect(update).not.toHaveProperty("jumpTo");
    expect(update).toMatchObject({ cutOffToolCalls: ["write_file"], [BLANK_TURN_CHANNEL]: null });
  });

  it("clears the instruction once a turn completes without a cut-off call", () => {
    const turn = new AIMessage({ id: "a", content: "Done.", response_metadata: { finish_reason: "stop" } });

    expect(afterModel({ messages: [turn] })).toMatchObject({ cutOffToolCalls: [] });
  });

  it("adds the hidden instruction to the system prompt only while a retry is pending", async () => {
    const seen: ModelRequestLike[] = [];
    const handler = async (request: ModelRequestLike) => {
      seen.push(request);
      return new AIMessage("ok");
    };
    const base = { messages: [new HumanMessage("edit")], systemMessage: new SystemMessage("Base prompt.") };

    await middleware.wrapModelCall({ ...base, state: { cutOffToolCalls: ["edit_file"] } }, handler);
    await middleware.wrapModelCall({ ...base, state: { cutOffToolCalls: [] } }, handler);

    expect(seen[0]!.systemMessage.text).toContain("Base prompt.");
    expect(seen[0]!.systemMessage.text).toContain(toolCallCutOffInstruction(["edit_file"]));
    expect(seen[1]!.systemMessage.text).toBe("Base prompt.");
  });

  it("names each cut-off tool once in the hidden instruction", () => {
    expect(toolCallCutOffInstruction(["edit_file", "edit_file"])).toBe(toolCallCutOffInstruction(["edit_file"]));
  });

  it("clears the flag and the retry budget when a run starts", () => {
    expect(middleware.beforeAgent()).toEqual({
      [BLANK_TURN_CHANNEL]: null,
      cutOffRetries: 0,
      cutOffToolCalls: [],
    });
  });

  it("writes the reason from the latest model reply on every call, null included", () => {
    expect(afterModel({ messages: [new HumanMessage("go"), reasoningOnly("length")] })).toEqual({
      [BLANK_TURN_CHANNEL]: "length",
      cutOffToolCalls: [],
    });
    expect(
      afterModel({ messages: [new HumanMessage("go"), new AIMessage({ content: "", response_metadata: { finish_reason: "content_filter" } })] }),
    ).toEqual({
      [BLANK_TURN_CHANNEL]: "content_filter",
      cutOffToolCalls: [],
    });
    expect(afterModel({ messages: [new HumanMessage("go"), new AIMessage("done")] })).toEqual({
      [BLANK_TURN_CHANNEL]: null,
      cutOffToolCalls: [],
    });
  });
});

describe("withCutOffToolCallsInvalid", () => {
  const streamed = (finishReason: string, args: string) =>
    new AIMessageChunk({ content: "", response_metadata: { finish_reason: finishReason } }).concat(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ type: "tool_call_chunk", id: "call-1", name: "edit_file", args, index: 0 }],
      }),
    );

  it("turns a call whose streamed arguments stop mid-JSON at the limit into an invalid call", () => {
    const repaired = withCutOffToolCallsInvalid(streamed("max_tokens", '{"old_string":"unfin'));
    expect(repaired.tool_calls).toEqual([]);
    expect(repaired.invalid_tool_calls).toMatchObject([{ type: "invalid_tool_call", id: "call-1", name: "edit_file" }]);
    expect(blankTurnReason(repaired)).toBe("length");
  });

  it("keeps a call whose arguments completed before the limit", () => {
    const message = streamed("length", '{"old_string":"done"}');
    expect(withCutOffToolCallsInvalid(message)).toBe(message);
  });

  it("keeps a call that ended for any other reason", () => {
    const message = streamed("stop", '{"old_string":"unfin');
    expect(withCutOffToolCallsInvalid(message)).toBe(message);
  });

  it("drops a cut-off call's provider-native copies and keeps the completed call's", () => {
    // Replay builds calls from content blocks and additional_kwargs too, so a copy left
    // there would reach the provider as a call with no result.
    const message = new AIMessageChunk({
      content: [
        { type: "text", text: "Writing it now.", index: 0 },
        { type: "tool_use", id: "a", name: "ls", input: '{"path":"/"}', index: 1 },
        { type: "tool_use", id: "b", name: "write_file", input: '{"content":"unfin', index: 2 },
        { type: "input_json_delta", input: "", index: 2 },
      ],
      additional_kwargs: {
        tool_calls: [
          { id: "a", type: "function", function: { name: "ls", arguments: '{"path":"/"}' } },
          { id: "b", type: "function", function: { name: "write_file", arguments: '{"content":"unfin' } },
        ],
      },
      response_metadata: { stop_reason: "max_tokens" },
      tool_call_chunks: [
        { type: "tool_call_chunk", id: "a", name: "ls", args: '{"path":"/"}', index: 1 },
        { type: "tool_call_chunk", id: "b", name: "write_file", args: '{"content":"unfin', index: 2 },
      ],
    });

    const repaired = withCutOffToolCallsInvalid(message);

    expect(repaired.tool_calls?.map((call) => call.id)).toEqual(["a"]);
    expect(repaired.invalid_tool_calls?.map((call) => call.id)).toEqual(["b"]);
    expect(repaired.content).toEqual([
      { type: "text", text: "Writing it now.", index: 0 },
      { type: "tool_use", id: "a", name: "ls", input: '{"path":"/"}', index: 1 },
    ]);
    expect(repaired.additional_kwargs.tool_calls?.map((call) => call.id)).toEqual(["a"]);
  });

  it("drops the native tool_calls entry entirely when every call was cut off", () => {
    const message = new AIMessageChunk({
      content: "",
      additional_kwargs: {
        tool_calls: [{ id: "b", type: "function", function: { name: "write_file", arguments: '{"content":"unfin' } }],
      },
      response_metadata: { finish_reason: "length" },
      tool_call_chunks: [{ type: "tool_call_chunk", id: "b", name: "write_file", args: '{"content":"unfin', index: 0 }],
    });

    const repaired = withCutOffToolCallsInvalid(message);

    expect(repaired.tool_calls).toEqual([]);
    expect(repaired.additional_kwargs).not.toHaveProperty("tool_calls");
  });
});
