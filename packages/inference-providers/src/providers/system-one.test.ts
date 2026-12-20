import { describe, expect, it, vi } from "vitest";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { servesDecisions, SystemOneDecisionModel } from "./system-one.js";

const ENDPOINT = "http://localhost:8080/v1/systemone";

function serving(body: unknown, status = 200) {
  return vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  );
}

function requestBody(fetchFn: ReturnType<typeof serving>): Record<string, unknown> {
  return JSON.parse(String(fetchFn.mock.calls[0]![1]!.body)) as Record<string, unknown>;
}

const CHOICE = {
  type: "choice",
  instructions: "Which team?",
  criteria: { billing: "payments", technical: "bugs" },
} as const;

describe("SystemOneDecisionModel", () => {
  it("posts state and questions keyed by id and returns the typed answers", async () => {
    const fetchFn = serving({
      model: "lev",
      answers: {
        team: { type: "choice", choice: "billing", probabilities: { billing: 0.9, technical: 0.1 }, confidence: 0.8 },
      },
      usage: { input_tokens: 40, output_tokens: 0 },
    });
    const model = new SystemOneDecisionModel({ model: "lev", provider: "llamacpp", endpoint: ENDPOINT, fetch: fetchFn });

    const result = await model.decide({ state: { subject: "Charged twice" }, questions: { team: CHOICE } });

    expect(result).toEqual({
      model: "lev",
      answers: {
        team: { type: "choice", choice: "billing", probabilities: { billing: 0.9, technical: 0.1 }, confidence: 0.8 },
      },
    });
    expect(fetchFn.mock.calls[0]![0]).toBe(ENDPOINT);
    expect(requestBody(fetchFn)).toEqual({
      model: "lev",
      state: { subject: "Charged twice" },
      questions: { team: CHOICE },
    });
    expect(new Headers(fetchFn.mock.calls[0]![1]!.headers).has("authorization")).toBe(false);
  });

  it("sends messages inside state as role and content", async () => {
    const fetchFn = serving({ model: "lev", answers: { refund: { type: "noul", noul: 0.7 } } });
    const model = new SystemOneDecisionModel({ model: "lev", provider: "ollama", endpoint: ENDPOINT, fetch: fetchFn });

    await model.decide({
      state: { thread: [new HumanMessage("Refund me"), new AIMessage("Let me check.")] },
      questions: { refund: { type: "noul", instructions: "Is this a refund request?" } },
    });

    expect(requestBody(fetchFn).state).toEqual({
      thread: [
        { role: "user", content: "Refund me" },
        { role: "assistant", content: "Let me check." },
      ],
    });
  });

  it("sends a bearer key when one is configured", async () => {
    const fetchFn = serving({ model: "jev", answers: { u: { type: "noul", noul: 0.1 } } });
    const model = new SystemOneDecisionModel({
      model: "jev",
      provider: "openrouter",
      endpoint: ENDPOINT,
      apiKey: "sk-test",
      fetch: fetchFn,
    });

    await model.decide({ state: "x", questions: { u: { type: "noul", instructions: "Urgent?" } } });

    expect(new Headers(fetchFn.mock.calls[0]![1]!.headers).get("authorization")).toBe("Bearer sk-test");
  });

  it.each([
    ["an OpenAI-style error object", { error: { message: "questions.b: unsupported type" } }, "questions.b: unsupported type"],
    ["a bare error string", { error: "model \"chat\" is not a decision model" }, "model \"chat\" is not a decision model"],
  ])("surfaces %s", async (_label, body, detail) => {
    const model = new SystemOneDecisionModel({
      model: "lev",
      provider: "llamacpp",
      endpoint: ENDPOINT,
      fetch: serving(body, 400),
    });

    await expect(
      model.decide({ state: "x", questions: { u: { type: "noul", instructions: "?" } } }),
    ).rejects.toMatchObject({ name: "SystemOneDecisionError", status: 400, message: expect.stringContaining(detail) });
  });

  it("marks a rejected key so the error taxonomy can ask for new credentials", async () => {
    const model = new SystemOneDecisionModel({
      model: "jev",
      provider: "openrouter",
      endpoint: ENDPOINT,
      fetch: serving({ error: { message: "No auth" } }, 401),
    });

    await expect(
      model.decide({ state: "x", questions: { u: { type: "noul", instructions: "?" } } }),
    ).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
  });

  it("rejects a reply that leaves a question unanswered", async () => {
    const model = new SystemOneDecisionModel({
      model: "lev",
      provider: "llamacpp",
      endpoint: ENDPOINT,
      fetch: serving({ model: "lev", answers: {} }),
    });

    await expect(model.decide({ state: "x", questions: { team: CHOICE } })).rejects.toThrow(/no answer for question "team"/);
  });

  it("forwards the abort signal", async () => {
    const fetchFn = serving({ model: "lev", answers: { u: { type: "noul", noul: 0.5 } } });
    const model = new SystemOneDecisionModel({ model: "lev", provider: "llamacpp", endpoint: ENDPOINT, fetch: fetchFn });
    const controller = new AbortController();

    await model.decide(
      { state: "x", questions: { u: { type: "noul", instructions: "?" } } },
      { signal: controller.signal },
    );

    expect(fetchFn.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
  });
  it("keeps a Date in state serializable through its toJSON", async () => {
    const fetchFn = serving({ model: "lev", answers: { u: { type: "noul", noul: 0.5 } } });
    const model = new SystemOneDecisionModel({ model: "lev", provider: "llamacpp", endpoint: ENDPOINT, fetch: fetchFn });
    await model.decide({
      state: { at: new Date("2026-12-19T12:00:00Z") } as never,
      questions: { u: { type: "noul", instructions: "?" } },
    });
    expect(requestBody(fetchFn).state).toEqual({ at: "2026-12-19T12:00:00.000Z" });
  });

  it("shows a plain-text error body", async () => {
    const fetchFn = vi.fn(async () => new Response("upstream timed out", { status: 502 }));
    const model = new SystemOneDecisionModel({ model: "lev", provider: "llamacpp", endpoint: ENDPOINT, fetch: fetchFn });
    await expect(
      model.decide({ state: "x", questions: { u: { type: "noul", instructions: "?" } } }),
    ).rejects.toThrow("Decision request to llamacpp failed (502): upstream timed out");
  });
});

describe("servesDecisions", () => {
  it("reads the decisions output modality from a /models entry", () => {
    expect(servesDecisions({ id: "lev", architecture: { output_modalities: ["decisions"] } })).toBe(true);
    expect(servesDecisions({ id: "qwen", architecture: { output_modalities: ["text"] } })).toBe(false);
    expect(servesDecisions({ id: "bare" })).toBe(false);
  });
});
