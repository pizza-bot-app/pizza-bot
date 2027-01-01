/** `ask_user`: every checkpointed agent's question to the user, whose answer becomes its tool result. */
import { tool } from "@langchain/core/tools";
import { createMiddleware, type InterruptOnConfig } from "langchain";
import { z } from "zod";
import {
  ASK_USER_CHOICE_CHARS,
  ASK_USER_CHOICES_MAX,
  TODO_NOTE_MAX,
  answerText,
  questionChoices,
  type InterruptOnPolicy,
  type QuestionChoices,
  type ResumeCommand,
} from "@pizza-bot/core";

export const ASK_USER_TOOL = "ask_user";

const askUserSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1)
    .max(TODO_NOTE_MAX)
    .describe("One clear question the user can answer in a sentence."),
  choices: z
    .array(z.string().trim().min(1).max(ASK_USER_CHOICE_CHARS))
    .max(ASK_USER_CHOICES_MAX)
    .refine((choices) => new Set(choices).size === choices.length, "choices must be different from each other")
    .optional()
    .describe(`Up to ${ASK_USER_CHOICES_MAX} short answers to offer. The user can always type another, so never add an "other" choice.`),
  multiple: z.boolean().optional().describe("Set to true whenever more than one choice could apply. Otherwise the user can pick only one."),
});

/** `ask_user` pauses before it runs, and the user's answer becomes its result. */
export const ASK_USER_INTERRUPT_ON: Record<typeof ASK_USER_TOOL, InterruptOnConfig> = {
  [ASK_USER_TOOL]: {
    allowedDecisions: ["respond"],
    // The pause comes before the schema check, so a call with bad choices skips it and fails the check instead.
    when: ({ toolCall }) => toolCall.args.choices == null || askUserSchema.safeParse(toolCall.args).success,
  },
};

/**
 * Set on a delegation that cannot pause, such as `task()` from sandboxed code:
 * the subagent it starts is not offered `ask_user`.
 */
export const NO_ASK_USER_CONFIG_KEY = "__pizza_bot_no_ask_user";

export function askUserTool() {
  return tool(
    // Runs only if the pause is bypassed; HITL answers it with the user's reply.
    () => "The user has not answered yet; end your turn and check again later.",
    {
      name: ASK_USER_TOOL,
      description:
        "Ask the user a question and wait for their answer, which comes back as this tool's result. " +
        "Use only when you are blocked on a decision only the user can make; otherwise make a sensible " +
        "assumption and say so. When you know the likely answers, offer them as `choices`. Ask one thing at a time, and never ask for passwords, keys or other secrets.",
      schema: askUserSchema,
    },
  );
}

/**
 * Checks a resume's answers against the choices its questions offered, and turns
 * each picked answer into the text the model reads.
 */
export function resolvePickedAnswers(command: ResumeCommand, interrupt: unknown): ResumeCommand {
  const requests = (interrupt as { actionRequests?: Array<{ name?: unknown; args?: unknown }> } | undefined)?.actionRequests;
  return {
    ...command,
    decisions: command.decisions.map((decision, index) => {
      const request = Array.isArray(requests) ? requests[index] : undefined;
      const offered = request?.name === ASK_USER_TOOL ? questionChoices(request.args) : undefined;
      const problem = answerProblem(decision, offered);
      if (problem) throw new Error(`Invalid answer to ${ASK_USER_TOOL}: ${problem}.`);
      const { picked, ...rest } = decision;
      if (!picked || !offered) return rest;
      const inOfferedOrder = offered.choices.filter((choice) => picked.includes(choice));
      return { ...rest, message: answerText(inOfferedOrder, rest.message) };
    }),
  };
}

function answerProblem(
  { decision, picked, message }: { decision: string; picked?: unknown; message?: unknown },
  offered: QuestionChoices | undefined,
): string | undefined {
  if (!offered || decision !== "respond") return picked === undefined ? undefined : "it has no choices to pick from";
  if (message !== undefined && typeof message !== "string") return "a typed answer must be text";
  const labels = picked ?? [];
  if (!Array.isArray(labels)) return "picked must be a list of choices";
  if (!labels.every((label) => offered.choices.includes(label))) return "picked holds a choice that was not offered";
  if (new Set(labels).size !== labels.length) return "picked repeats a choice";
  const typed = Boolean(message?.trim());
  if (labels.length === 0 && !typed) return "it is empty";
  if (!offered.multiple && labels.length + (typed ? 1 : 0) > 1) return "it takes one choice or a typed answer";
  return undefined;
}

/** Withholds `ask_user` from the model when the run was dispatched with {@link NO_ASK_USER_CONFIG_KEY}. */
export function askUserGuardMiddleware() {
  return createMiddleware({
    name: "askUserGuard",
    wrapModelCall: async (request, handler) => {
      const configurable = request.runtime?.configurable as Record<string, unknown> | undefined;
      if (!configurable?.[NO_ASK_USER_CONFIG_KEY]) return handler(request);
      return handler({
        ...request,
        tools: (request.tools ?? []).filter((candidate) => (candidate as { name?: unknown }).name !== ASK_USER_TOOL),
      });
    },
  });
}

/** Whether a policy pauses any tool for approval, not just `ask_user` for an answer. */
export function gatesApproval(interruptOn: InterruptOnPolicy | undefined): boolean {
  return Object.entries(interruptOn ?? {}).some(([name, config]) => name !== ASK_USER_TOOL && config !== false);
}
