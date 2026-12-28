import { describe, expect, it } from "vitest";
import { collectTemplateRoots, evaluateCondition, evaluateWhen, renderTemplate, renderValue } from "./graph-template.js";

const state = { input: { body: { n: 3, tags: ["a", "b"], who: "Ada" } }, summary: "ok" };

describe("graph templates", () => {
  it("returns the raw value for a whole-string template and text otherwise", () => {
    expect(renderTemplate("{{ input.body.tags }}", state)).toEqual(["a", "b"]);
    expect(renderTemplate("Hi {{input.body.who}}: {{input.body.tags}} {{missing.x}}", state)).toBe(
      'Hi Ada: ["a","b"] ',
    );
  });

  it("leaves an empty placeholder as text and stays linear on long runs of spaces", () => {
    expect(renderTemplate("{{  }} and {{summary}}", state)).toBe("{{  }} and ok");
    const hostile = `{{${" ".repeat(50_000)}z`;
    const started = performance.now();
    expect(renderTemplate(hostile, state)).toBe(hostile);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("renders nested JSON and does not read inherited properties", () => {
    expect(renderValue({ q: "{{summary}}", list: ["{{input.body.n}}"] }, state)).toEqual({
      q: "ok",
      list: [3],
    });
    expect(renderTemplate("{{summary.constructor}}", state)).toBeUndefined();
  });
});

describe("evaluateCondition", () => {
  it.each([
    [{ path: "input.body.n", op: "gt", value: 2 }, true],
    [{ path: "input.body.n", op: "lte", value: 2 }, false],
    [{ path: "input.body.n", op: "gt", value: "2" }, false],
    [{ path: "input.body.tags", op: "contains", value: "b" }, true],
    [{ path: "summary", op: "eq", value: "ok" }, true],
    [{ path: "nope", op: "exists" }, false],
    [{ path: "summary", op: "truthy" }, true],
    [{ path: "input.body.tags", op: "empty" }, false],
    [{ path: "nope", op: "empty" }, true],
  ] as const)("%j -> %s", (condition, expected) => {
    expect(evaluateCondition(condition, state)).toBe(expected);
  });

  it("treats an empty list, object, or string as empty", () => {
    const picks = { a: [], b: {}, c: "", d: { picked: [] } };
    for (const path of ["a", "b", "c", "d.picked"]) {
      expect(evaluateCondition({ path, op: "empty" }, picks)).toBe(true);
    }
    expect(evaluateCondition({ path: "d", op: "empty" }, picks)).toBe(false);
  });

  it("compares objects by content, whatever order their keys were written in", () => {
    const nested = { reply: { kind: "order", items: [{ name: "olive", qty: 2 }] } };
    const reordered = { items: [{ qty: 2, name: "olive" }], kind: "order" };
    expect(evaluateCondition({ path: "reply", op: "eq", value: reordered }, nested)).toBe(true);
    expect(evaluateCondition({ path: "reply", op: "neq", value: reordered }, nested)).toBe(false);
    expect(
      evaluateCondition({ path: "reply.items", op: "contains", value: { qty: 2, name: "olive" } }, nested),
    ).toBe(true);
    expect(evaluateCondition({ path: "reply", op: "eq", value: { ...reordered, extra: 1 } }, nested)).toBe(false);
    expect(evaluateCondition({ path: "list", op: "eq", value: [2, 1] }, { list: [1, 2] })).toBe(false);
  });

  it("evaluates single and compound AND when conditions", () => {
    expect(evaluateWhen({ path: "input.body.n", op: "gte", value: 3 }, state)).toBe(true);
    expect(
      evaluateWhen(
        [
          { path: "input.body.n", op: "gte", value: 2 },
          { path: "input.body.n", op: "lt", value: 5 },
        ],
        state,
      ),
    ).toBe(true);
    expect(
      evaluateWhen(
        [
          { path: "input.body.n", op: "gte", value: 2 },
          { path: "input.body.n", op: "lt", value: 3 },
        ],
        state,
      ),
    ).toBe(false);
  });

  it("collects root keys from nested templates", () => {
    expect(
      [...collectTemplateRoots({
        prompt: "Hi {{email.subject}} from {{ input.owner }}",
        nested: ["{{config.limit}}", "{{  }}", 42],
      })].sort(),
    ).toEqual(["config", "email", "input"]);
  });
});
