import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { describe, expect, it } from "vitest";
import { testModelConnection } from "./model-test.js";

const model = (invoke: (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>) =>
  async () => ({ invoke }) as unknown as BaseChatModel;
const failure = (message: string, extra: object = {}) => Object.assign(new Error(message), extra);

describe("testModelConnection", () => {
  it("succeeds when the model answers", async () => {
    expect(await testModelConnection(model(async () => "OK"))).toEqual({ ok: true });
  });

  it.each([
    [failure("Incorrect API key provided", { status: 401 }), "AUTH_EXPIRED"],
    [failure("no such model", { status: 404 }), "MODEL_UNAVAILABLE"],
    [failure("slow down", { $metadata: { httpStatusCode: 429 } }), "RATE_LIMIT"],
    [failure("socket closed"), "GENERAL"],
  ])("classifies %s", async (error, code) => {
    const result = await testModelConnection(model(() => Promise.reject(error)));
    expect(result).toEqual({ ok: false, code, message: error.message });
  });

  it("drops LangChain's developer link", async () => {
    const error = failure("401 Bad key\n\nTroubleshooting URL: https://docs.langchain.com/x/\n", { status: 401 });
    expect(await testModelConnection(model(() => Promise.reject(error)))).toMatchObject({ message: "401 Bad key" });
  });

  it("reports a model that cannot be built", async () => {
    const result = await testModelConnection(() => Promise.reject(failure("not configured")));
    expect(result).toMatchObject({ ok: false, message: "not configured" });
  });

  it("keeps credentials out of the reported error", async () => {
    const result = await testModelConnection(
      model(() => Promise.reject(failure("failed with Authorization: Bearer abc123secret"))),
    );
    expect(JSON.stringify(result)).not.toContain("abc123secret");
  });

  it("redacts a configured key that the provider echoes back", async () => {
    const result = await testModelConnection(
      model(() => Promise.reject(failure("Invalid API key: synthetic-key-value"))),
      { secrets: ["synthetic-key-value"] },
    );
    expect(result).toMatchObject({ message: "Invalid API key: <redacted>" });
  });

  it("gives up on a model that never answers", async () => {
    const hang = model(
      (_input, { signal }) =>
        new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    expect(await testModelConnection(hang, { timeoutMs: 20 })).toMatchObject({ ok: false, code: "TIMEOUT" });
  });
});
