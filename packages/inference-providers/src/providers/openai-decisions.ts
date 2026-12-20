/** OpenAI Decisions behind the System One vocabulary: `noul` ↔ `predicate`, criteria ↔ choices/levels, no `box`. */
import { isBaseMessage } from "@langchain/core/messages";
import type { OpenAIDecisions } from "@langchain/openai";
import type {
  DecisionAnswer,
  DecisionModel,
  DecisionQuestion,
  DecisionRequest,
  DecisionResult,
  DecisionState,
} from "@pizza-bot/core";

type OpenAiRequest = Parameters<OpenAIDecisions["invoke"]>[0];
type OpenAiQuestion = OpenAiRequest["questions"][string];
type OpenAiAnswer = Awaited<ReturnType<OpenAIDecisions["invoke"]>>["answers"][string];

// The Decisions API's own bounds; System One allows a single-option choice and any number of levels or questions.
const MAX_QUESTIONS = 400;
const CHOICES = { min: 2, max: 255 };
const LEVELS = { min: 2, max: 10 };

export class UnsupportedDecisionQuestionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedDecisionQuestionError";
  }
}

export class OpenAiDecisionModel implements DecisionModel {
  constructor(private readonly client: Pick<OpenAIDecisions, "invoke" | "model">) {}

  get model(): string {
    return this.client.model;
  }

  async decide(request: DecisionRequest, options: { signal?: AbortSignal } = {}): Promise<DecisionResult> {
    const count = Object.keys(request.questions).length;
    if (count > MAX_QUESTIONS) {
      throw new UnsupportedDecisionQuestionError(
        `OpenAI Decisions answers at most ${MAX_QUESTIONS} questions per request, not ${count}.`,
      );
    }
    const questions = Object.fromEntries(
      Object.entries(request.questions).map(([id, question]) => [id, toOpenAiQuestion(id, question)]),
    );
    const result = await this.client.invoke(
      { input: toOpenAiInput(request.state), questions },
      options.signal ? { signal: options.signal } : {},
    );
    return {
      model: result.model,
      answers: Object.fromEntries(
        Object.entries(result.answers).map(([id, answer]) => [id, fromOpenAiAnswer(answer, request.questions[id])]),
      ),
    };
  }
}

function toOpenAiQuestion(id: string, question: DecisionQuestion): OpenAiQuestion {
  const instructions = asText(question.instructions);
  switch (question.type) {
    case "noul": {
      const { true: yes, false: no } = question.criteria ?? {};
      const criteria = [
        yes === undefined ? undefined : `Yes means: ${asText(yes)}`,
        no === undefined ? undefined : `No means: ${asText(no)}`,
      ].filter((line): line is string => line !== undefined);
      return {
        type: "predicate",
        instructions: criteria.length > 0 ? `${instructions}\n\n${criteria.join("\n")}` : instructions,
      };
    }
    case "choice":
      assertCount(id, "choice", Object.keys(question.criteria).length, CHOICES, "options");
      return {
        type: "choice",
        instructions,
        choices: Object.fromEntries(
          Object.entries(question.criteria).map(([label, description]) => [
            label,
            description === null ? null : asText(description),
          ]),
        ),
      };
    case "score":
      assertCount(id, "score", question.criteria.length, LEVELS, "levels");
      return { type: "score", instructions, levels: question.criteria.map(asText) };
    case "box":
      throw new UnsupportedDecisionQuestionError(
        `OpenAI Decisions cannot answer box question "${id}".`,
      );
  }
}

function assertCount(
  id: string,
  type: string,
  count: number,
  bounds: { min: number; max: number },
  noun: string,
): void {
  if (count < bounds.min || count > bounds.max) {
    throw new UnsupportedDecisionQuestionError(
      `OpenAI Decisions needs ${bounds.min} to ${bounds.max} ${noun} for ${type} question "${id}", not ${count}.`,
    );
  }
}

function fromOpenAiAnswer(answer: OpenAiAnswer, question: DecisionQuestion | undefined): DecisionAnswer {
  switch (answer.type) {
    case "predicate":
      return { type: "noul", noul: answer.probability };
    case "choice":
      return {
        type: "choice",
        choice: answer.choice,
        probabilities: Object.fromEntries(answer.probabilities.map((p) => [p.value, p.probability])),
        confidence: answer.confidence,
      };
    case "score": {
      // `value` is the zero-based level index; the legend keeps the rubric as asked, not its stringified label.
      const levels = question?.type === "score" ? question.criteria : undefined;
      return {
        type: "score",
        score: answer.score,
        legend: Object.fromEntries(answer.probabilities.map((p) => [String(p.value), levels?.[p.value] ?? p.label])),
        probabilities: Object.fromEntries(answer.probabilities.map((p) => [String(p.value), p.probability])),
        confidence: answer.confidence,
      };
    }
    case "refusal":
      return { type: "refusal" };
  }
}

// OpenAI takes text, messages, or JSON objects; a top-level array of anything else is wrapped as an object.
function toOpenAiInput(state: DecisionState): OpenAiRequest["input"] {
  if (!Array.isArray(state)) return state as OpenAiRequest["input"];
  if (state.every(isBaseMessage)) return state;
  if (state.every((item) => isPlainObject(item))) return state as Record<string, unknown>[];
  return { state };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && !isBaseMessage(value);
}

function asText(value: unknown): string {
  // JSON.stringify(undefined) is undefined, not a string.
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}
