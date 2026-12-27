/** Decision models: typed, probabilistic answers to named questions, kept apart from chat models. */
import type { Answer, Question, State } from "@langchain/core/decisions";
import type { ModelDescriptor } from "./model-provider.js";

export type {
  Question as DecisionQuestion,
  State as DecisionState,
} from "@langchain/core/decisions";

/** LangChain's System One answers have no refusal; OpenAI's Decisions API returns one per question. */
export interface DecisionRefusal {
  type: "refusal";
  refusal?: string;
}

export type DecisionAnswer = Answer | DecisionRefusal;

export interface DecisionRequest {
  state: State;
  questions: Record<string, Question>;
}

export interface DecisionResult {
  /** The model that answered, as the provider reports it. */
  model: string;
  answers: Record<string, DecisionAnswer>;
}

export interface DecisionModel {
  readonly model: string;
  decide(request: DecisionRequest, options?: { signal?: AbortSignal }): Promise<DecisionResult>;
}

/** Shares the provider's credentials and settings entry; its catalog never feeds chat selection. */
export interface DecisionCapability {
  listModels(): Promise<ModelDescriptor[]>;
  buildModel(modelId: string): Promise<DecisionModel>;
}
