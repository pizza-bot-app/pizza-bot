/** `ask_user`: every checkpointed agent's free-text question to the user, answered as its tool result. */
import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { z } from "zod";
import { TODO_NOTE_MAX, type InterruptOnPolicy } from "@pizza-bot/core";

export const ASK_USER_TOOL = "ask_user";

/** `ask_user` pauses before it runs, and the user's typed reply becomes its result. */
export const ASK_USER_INTERRUPT_ON: InterruptOnPolicy = {
  [ASK_USER_TOOL]: { allowedDecisions: ["respond"] },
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
        "assumption and say so. Ask one thing at a time, and never ask for passwords, keys or other secrets.",
      schema: z.object({
        question: z
          .string()
          .trim()
          .min(1)
          .max(TODO_NOTE_MAX)
          .describe("One clear question the user can answer in a sentence."),
      }),
    },
  );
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
