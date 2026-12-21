import { AIMessage, HumanMessage, type AIMessageChunk } from "@langchain/core/messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleLangChainModelProvider } from "./google.js";
import { prepareGoogleMessages } from "./google-tool-call-fix.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Google thought-signature compatibility", () => {
  it("replays signed v1 tool calls as provider-native function calls", () => {
    const original = new AIMessage({
      content: [
        { type: "text", text: "Let me check." },
        {
          type: "tool_call",
          id: "call-1",
          name: "search",
          args: { query: "AWS" },
          thoughtSignature: "opaque-signature",
        },
      ],
      tool_calls: [{
        type: "tool_call",
        id: "call-1",
        name: "search",
        args: { query: "AWS" },
      }],
      response_metadata: { output_version: "v1", model_provider: "google" },
    });

    const prepared = prepareGoogleMessages([
      new HumanMessage("Search for AWS"),
      original,
    ]);

    expect(prepared[0]).not.toBeInstanceOf(AIMessage);
    expect(prepared[1]).not.toBe(original);
    expect((prepared[1] as AIMessage).content).toEqual([
      { type: "text", text: "Let me check." },
      {
        type: "functionCall",
        functionCall: {
          id: "call-1",
          name: "search",
          args: { query: "AWS" },
        },
        thoughtSignature: "opaque-signature",
      },
    ]);
    expect(prepared[1]?.response_metadata.output_version).toBeUndefined();
    expect(original.response_metadata.output_version).toBe("v1");
    expect(original.content[1]).toMatchObject({
      type: "tool_call",
      thoughtSignature: "opaque-signature",
    });
  });

  it("streams separate Gemini calls with stable IDs and replayable signatures", async () => {
    const sse = [
      { parts: [{ functionCall: { name: "search", args: { query: "AWS" } }, thoughtSignature: "sig-1" }] },
      { parts: [{ functionCall: { id: "call-2", name: "lookup", args: { id: 7 } } }] },
    ].map((content, index) => `data: ${JSON.stringify({
      candidates: [{
        content: { role: "model", ...content },
        ...(index === 1 ? { finishReason: "STOP" } : {}),
      }],
    })}\n\n`).join("");
    const fetchFn = vi.fn(async () => new Response(sse, {
      headers: { "content-type": "text/event-stream" },
    }));
    vi.stubGlobal("fetch", fetchFn);
    const model = await new GoogleLangChainModelProvider({
      apiKey: "test-key",
      platform: "gcp",
      models: [{ id: "gemini-4-neon", provider: "google", displayName: "Gemini 4 Neon" }],
    }).buildModel("gemini-4-neon");

    let message: AIMessageChunk | undefined;
    for await (const chunk of await model.stream("Search for AWS")) {
      message = message ? message.concat(chunk) : chunk;
    }
    if (!message) throw new Error("Expected a streamed Gemini response");

    expect(message.tool_calls).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^lc-tool-call-/),
        name: "search",
        args: { query: "AWS" },
        thoughtSignature: "sig-1",
      }),
      expect.objectContaining({ id: "call-2", name: "lookup", args: { id: 7 } }),
    ]);

    const replay = prepareGoogleMessages([
      new AIMessage({ content: "", tool_calls: message.tool_calls ?? [] }),
    ])[0] as AIMessage;
    expect(replay.content).toEqual([
      {
        type: "functionCall",
        functionCall: { name: "search", args: { query: "AWS" } },
        thoughtSignature: "sig-1",
      },
      {
        type: "functionCall",
        functionCall: { id: "call-2", name: "lookup", args: { id: 7 } },
      },
    ]);
  });
});
