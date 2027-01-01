/** Pickers for a question's offered choices, shared by the chat's question card and the workflow run pane. */
import { useId } from "react";
import type { QuestionChoices } from "@pizza-bot/core";
import { toggleChoice, type QuestionAnswer } from "@/projection";
import { Button } from "@/components/ui/button";

/** Radios or checkboxes, for an answer that is sent separately. */
export function ChoiceList({
  legend,
  choices,
  multiple,
  picked,
  disabled,
  onToggle,
}: {
  legend: string;
  choices: readonly string[];
  multiple: boolean;
  /** Indexes, since a workflow's labels can repeat. */
  picked: readonly number[];
  disabled: boolean;
  onToggle: (index: number) => void;
}) {
  const name = useId();
  return (
    <fieldset className="choice-list" disabled={disabled}>
      <legend className="sr-only">{legend}</legend>
      {choices.map((label, index) => (
        <label key={index} className="choice-item">
          <input
            type={multiple ? "checkbox" : "radio"}
            name={name}
            checked={picked.includes(index)}
            onChange={() => onToggle(index)}
          />
          <span>{label}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** One question's choices: with `onAnswer` a single choice is sent by its own button, else it waits to be sent. */
export function QuestionChoicePicker({
  question,
  offered,
  answer,
  disabled,
  onChange,
  onAnswer,
}: {
  question: string;
  offered: QuestionChoices;
  answer: QuestionAnswer | undefined;
  disabled: boolean;
  onChange: (answer: QuestionAnswer) => void;
  onAnswer?: (answer: QuestionAnswer) => void;
}) {
  if (onAnswer && !offered.multiple) {
    return (
      <div className="choice-buttons" role="group" aria-label={question}>
        {offered.choices.map((choice) => (
          <Button
            key={choice}
            type="button"
            variant="outline"
            size="sm"
            className="choice-button"
            disabled={disabled}
            onClick={() => onAnswer({ picked: [choice] })}
          >
            {choice}
          </Button>
        ))}
      </div>
    );
  }
  return (
    <ChoiceList
      legend={`${question} (${offered.multiple ? "pick any" : "pick one"})`}
      choices={offered.choices}
      multiple={offered.multiple}
      picked={(answer?.picked ?? []).map((choice) => offered.choices.indexOf(choice))}
      disabled={disabled}
      onToggle={(index) => onChange(toggleChoice(answer, offered, offered.choices[index]!))}
    />
  );
}
