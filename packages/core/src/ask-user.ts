/** `ask_user` choices, as the web card, the runtime's answer check and a Todo's log all read them. */
export const ASK_USER_CHOICES_MAX = 10;
export const ASK_USER_CHOICE_CHARS = 200;

export interface QuestionChoices {
  choices: string[];
  multiple: boolean;
}

/** The choices an `ask_user` call offers; undefined for a question answered only in words. */
export function questionChoices(args: unknown): QuestionChoices | undefined {
  if (!args || typeof args !== "object") return undefined;
  const { choices, multiple } = args as { choices?: unknown; multiple?: unknown };
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  if (!choices.every((choice): choice is string => typeof choice === "string" && choice.trim() !== "")) return undefined;
  return { choices: choices.map((choice) => choice.trim()), multiple: multiple === true };
}

/** The picked choices and the user's own words as one text. */
export function answerText(picked: readonly string[], typed: string | undefined, separator = "\n"): string {
  const words = typed?.trim();
  if (picked.length === 0) return words ?? "";
  return [...picked, ...(words ? [`Other: ${words}`] : [])].join(separator);
}
