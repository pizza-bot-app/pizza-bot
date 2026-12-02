import { describe, it, expect, afterEach } from "vitest";
import {
  resolveMaxTokens,
  resolveRegion,
  supportedToolChoiceValues,
  reasoningRequestFields,
} from "./models.js";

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

describe("resolveRegion", () => {
  it("prefers the explicit region", () => {
    expect(resolveRegion("eu-west-1")).toBe("eu-west-1");
  });
});

describe("supportedToolChoiceValues", () => {
  it("asserts the full set for claude-sonnet-5 (which @langchain/aws's stale matcher rejects client-side)", () => {
    expect(supportedToolChoiceValues("global.anthropic.claude-sonnet-5")).toEqual([
      "auto",
      "any",
      "tool",
    ]);
  });

  it("covers every Claude family (haiku/opus ids too)", () => {
    expect(supportedToolChoiceValues("us.anthropic.claude-haiku-4-5-20251001-v1:0")).toEqual([
      "auto",
      "any",
      "tool",
    ]);
    expect(supportedToolChoiceValues("global.anthropic.claude-opus-5")).toEqual([
      "auto",
      "any",
      "tool",
    ]);
  });

  it("allows only auto for Claude 5.5 models, which reject forced tool choice", () => {
    expect(supportedToolChoiceValues("global.anthropic.claude-sonnet-5-5")).toEqual(["auto"]);
    expect(supportedToolChoiceValues("us.anthropic.claude-opus-5-5")).toEqual(["auto"]);
  });

  it("defers to @langchain/aws (undefined) for a non-Claude model so its own guard applies", () => {
    expect(supportedToolChoiceValues("mistral.mistral-large-2407-v1:0")).toBeUndefined();
  });
});

describe("reasoningRequestFields", () => {
  const anthropic = { reasoning_config: { type: "adaptive", display: "summarized" } };
  const ergo = { reasoning: { summary: "auto" } };

  it("follows the catalog's effort control, so new Claude families need no code change", () => {
    expect(reasoningRequestFields("global.anthropic.claude-haiku-5-5", ["toggle", "effort"]))
      .toEqual(anthropic);
    expect(reasoningRequestFields("global.anthropic.claude-fable-5-2", ["effort"])).toEqual(anthropic);
  });

  it("sends nothing to budget-only models, which reject adaptive reasoning", () => {
    expect(reasoningRequestFields("global.anthropic.claude-haiku-4-5-20251001-v1:0", [
      "toggle",
      "budget",
    ])).toBeUndefined();
  });

  it("uses the Ergo summary field, since Ergo rejects Anthropic's", () => {
    expect(reasoningRequestFields("global.amazon.ergo-1.0", ["effort"])).toEqual(ergo);
  });

  it("sends nothing for an effort model whose vendor field is unknown", () => {
    expect(reasoningRequestFields("us.amazon.nova-2-lite-v1:0", ["toggle", "effort"])).toBeUndefined();
  });

  it("falls back to the model id when the catalog is unavailable", () => {
    for (const id of [
      "global.anthropic.claude-sonnet-5",
      "global.anthropic.claude-haiku-5-5",
      "global.anthropic.claude-fable-5-2",
      "global.anthropic.claude-opus-4-6-v1",
      "anthropic.claude-opus-4-8",
    ]) {
      expect(reasoningRequestFields(id, undefined), id).toEqual(anthropic);
    }
    expect(reasoningRequestFields("us.amazon.ergo-1.0", undefined)).toEqual(ergo);
    expect(reasoningRequestFields("us.anthropic.claude-haiku-4-5-20251001-v1:0", undefined))
      .toBeUndefined();
    expect(reasoningRequestFields("global.anthropic.claude-sonnet-4-5-20250929-v1:0", undefined))
      .toBeUndefined();
    expect(reasoningRequestFields("mistral.mistral-large-2407-v1:0", undefined)).toBeUndefined();
  });
});
