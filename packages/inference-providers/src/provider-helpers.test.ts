import { afterEach, describe, expect, it } from "vitest";
import { positiveInteger, ProviderBuildError, resolveMaxTokens, statusOf } from "./provider-helpers.js";

describe("resolveMaxTokens", () => {
  const orig = process.env.PIZZA_MAX_TOKENS;
  afterEach(() => {
    if (orig === undefined) delete process.env.PIZZA_MAX_TOKENS;
    else process.env.PIZZA_MAX_TOKENS = orig;
  });

  it("prefers an explicit positive value", () => {
    expect(resolveMaxTokens(4096)).toBe(4096);
  });

  it("ignores a non-positive explicit value and falls through", () => {
    delete process.env.PIZZA_MAX_TOKENS;
    expect(resolveMaxTokens(0)).toBe(8192);
    expect(resolveMaxTokens(-1)).toBe(8192);
  });

  it("honors PIZZA_MAX_TOKENS when no explicit value", () => {
    process.env.PIZZA_MAX_TOKENS = "16000";
    expect(resolveMaxTokens()).toBe(16000);
  });

  it("defaults to 8192 (not @langchain/aws's dangerous 4096) so Sonnet 5 thinking can't blank the turn", () => {
    delete process.env.PIZZA_MAX_TOKENS;
    expect(resolveMaxTokens()).toBe(8192);
  });

  it("ignores a non-numeric PIZZA_MAX_TOKENS", () => {
    process.env.PIZZA_MAX_TOKENS = "lots";
    expect(resolveMaxTokens()).toBe(8192);
  });
});

describe("positiveInteger", () => {
  it("accepts positive safe integers from numbers and numeric strings", () => {
    expect(positiveInteger(8192)).toBe(8192);
    expect(positiveInteger("128000")).toBe(128000);
  });

  it("rejects zero, negatives, fractions, blanks, booleans, and non-numbers", () => {
    for (const value of [0, -1, 1.5, "", "  ", "lots", true, false, undefined, null]) {
      expect(positiveInteger(value)).toBeUndefined();
    }
  });
});

describe("statusOf", () => {
  it("reads `status`, falling back to `statusCode`", () => {
    expect(statusOf({ status: 429 })).toBe(429);
    expect(statusOf({ statusCode: 401 })).toBe(401);
    expect(statusOf({ status: "429" })).toBeUndefined();
    expect(statusOf(new Error("x"))).toBeUndefined();
    expect(statusOf(undefined)).toBeUndefined();
  });
});

describe("ProviderBuildError", () => {
  it("carries the provider name, recovery code, and cause", () => {
    const cause = new Error("upstream");
    const error = new ProviderBuildError("ExampleBuildError", "no key", "AUTH_EXPIRED", { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "ExampleBuildError", message: "no key", code: "AUTH_EXPIRED", cause });
  });
});
