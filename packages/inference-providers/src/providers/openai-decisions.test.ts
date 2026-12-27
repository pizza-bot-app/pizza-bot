import { describe, expect, it, vi } from "vitest";
import { HumanMessage } from "@langchain/core/messages";
import type { OpenAIDecisions } from "@langchain/openai";
import { OpenAiDecisionModel, UnsupportedDecisionQuestionError } from "./openai-decisions.js";

type Invoke = OpenAIDecisions["invoke"];

function client(answers: Record<string, unknown>) {
  const invoke = vi.fn(async (_request: Parameters<Invoke>[0], _options?: Parameters<Invoke>[1]) => ({
    model: "gpt-6-luna",
    answers,
    usage_metadata: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
  }));
  return { invoke, model: "gpt-6-luna" } as unknown as Pick<OpenAIDecisions, "invoke" | "model"> & {
    invoke: typeof invoke;
  };
}

describe("OpenAiDecisionModel", () => {
  it("asks System One questions in OpenAI's vocabulary", async () => {
    const fake = client({
      urgent: { type: "predicate", probability: 0.8 },
      team: { type: "choice", choice: "billing", probabilities: [], confidence: 0.9 },
      severity: { type: "score", score: 1, probabilities: [], confidence: 0.5 },
    });

    await new OpenAiDecisionModel(fake).decide({
      state: { ticket: "Charged twice" },
      questions: {
        urgent: { type: "noul", instructions: "Urgent?", criteria: { true: "an outage", false: { examples: ["a question"] } } },
        team: { type: "choice", instructions: "Which team?", criteria: { billing: "payments", other: null } },
        severity: { type: "score", instructions: "How severe?", criteria: ["low", { label: "high" }] },
      },
    });

    expect(fake.invoke.mock.calls[0]![0]).toEqual({
      input: { ticket: "Charged twice" },
      questions: {
        urgent: {
          type: "predicate",
          instructions: 'Urgent?\n\nYes means: an outage\nNo means: {"examples":["a question"]}',
        },
        team: { type: "choice", instructions: "Which team?", choices: { billing: "payments", other: null } },
        severity: { type: "score", instructions: "How severe?", levels: ["low", '{"label":"high"}'] },
      },
    });
  });

  it("returns answers in the System One shape, refusals included", async () => {
    const fake = client({
      urgent: { type: "predicate", probability: 0.8 },
      team: {
        type: "choice",
        choice: "billing",
        probabilities: [{ value: "billing", probability: 0.9 }, { value: "other", probability: 0.1 }],
        confidence: 0.85,
      },
      severity: {
        type: "score",
        score: 0.25,
        probabilities: [{ value: 0, label: "low", probability: 0.75 }, { value: 1, label: "high", probability: 0.25 }],
        confidence: 0.5,
      },
      unsafe: { type: "refusal" },
    });

    const result = await new OpenAiDecisionModel(fake).decide({
      state: "x",
      questions: {
        urgent: { type: "noul", instructions: "Urgent?" },
        team: { type: "choice", instructions: "Team?", criteria: { billing: null, other: null } },
        severity: { type: "score", instructions: "Severity?", criteria: ["low", "high"] },
        unsafe: { type: "noul", instructions: "Unsafe?" },
      },
    });

    expect(result).toEqual({
      model: "gpt-6-luna",
      answers: {
        urgent: { type: "noul", noul: 0.8 },
        team: { type: "choice", choice: "billing", probabilities: { billing: 0.9, other: 0.1 }, confidence: 0.85 },
        severity: {
          type: "score",
          score: 0.25,
          legend: { "0": "low", "1": "high" },
          probabilities: { "0": 0.75, "1": 0.25 },
          confidence: 0.5,
        },
        unsafe: { type: "refusal" },
      },
    });
  });

  it("refuses box questions before calling the API", async () => {
    const fake = client({});
    await expect(
      new OpenAiDecisionModel(fake).decide({ state: "x", questions: { where: { type: "box", instructions: "Find the logo" } } }),
    ).rejects.toBeInstanceOf(UnsupportedDecisionQuestionError);
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it.each([
    ["a one-option choice", { type: "choice", instructions: "?", criteria: { only: null } }],
    ["an eleven-level score", { type: "score", instructions: "?", criteria: Array.from({ length: 11 }, (_, i) => `level ${i}`) }],
  ] as const)("refuses %s, which OpenAI's bounds exclude, before calling the API", async (_label, question) => {
    const fake = client({});
    await expect(
      new OpenAiDecisionModel(fake).decide({ state: "x", questions: { q: question as never } }),
    ).rejects.toThrow(/question "q"/);
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it("refuses more than 400 questions before calling the API", async () => {
    const fake = client({});
    const questions = Object.fromEntries(
      Array.from({ length: 401 }, (_, i) => [`q${i}`, { type: "noul" as const, instructions: "?" }]),
    );
    await expect(new OpenAiDecisionModel(fake).decide({ state: "x", questions }))
      .rejects.toBeInstanceOf(UnsupportedDecisionQuestionError);
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it("keeps the asked rubric in a score's legend", async () => {
    const fake = client({
      severity: {
        type: "score",
        score: 1.1,
        probabilities: [
          { value: 0, label: "low", probability: 0.1 },
          { value: 1, label: '{"label":"mid"}', probability: 0.7 },
          { value: 2, label: "high", probability: 0.2 },
        ],
        confidence: 0.6,
      },
    });
    const result = await new OpenAiDecisionModel(fake).decide({
      state: "x",
      questions: { severity: { type: "score", instructions: "?", criteria: ["low", { label: "mid" }, "high"] } },
    });
    expect(result.answers.severity).toMatchObject({ score: 1.1, legend: { "0": "low", "1": { label: "mid" }, "2": "high" } });
  });

  it.each([
    ["messages", [new HumanMessage("hi")], [new HumanMessage("hi")]],
    ["objects", [{ a: 1 }, { b: 2 }], [{ a: 1 }, { b: 2 }]],
    ["mixed values", ["a", 1], { state: ["a", 1] }],
  ])("passes an array of %s as OpenAI input", async (_label, state, input) => {
    const fake = client({ u: { type: "predicate", probability: 0.5 } });
    await new OpenAiDecisionModel(fake).decide({ state, questions: { u: { type: "noul", instructions: "?" } } });
    expect(fake.invoke.mock.calls[0]![0].input).toEqual(input);
  });

  it("forwards the abort signal", async () => {
    const fake = client({ u: { type: "predicate", probability: 0.5 } });
    const signal = new AbortController().signal;
    await new OpenAiDecisionModel(fake).decide({ state: "x", questions: { u: { type: "noul", instructions: "?" } } }, { signal });
    expect(fake.invoke.mock.calls[0]![1]).toEqual({ signal });
  });

  it("never sends undefined as question text", async () => {
    const fake = client({ severity: { type: "score", score: 0, probabilities: [], confidence: 1 } });
    await new OpenAiDecisionModel(fake).decide({
      state: "x",
      questions: { severity: { type: "score", instructions: "How bad?", criteria: ["low", undefined] } },
    } as never);
    expect(fake.invoke.mock.calls[0]![0].questions.severity).toEqual({
      type: "score",
      instructions: "How bad?",
      levels: ["low", ""],
    });
  });
});
