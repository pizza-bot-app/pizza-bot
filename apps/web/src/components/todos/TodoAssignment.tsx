import { useEffect, useState } from "react";
import type { Todo, TodoAssignment as TodoAssignmentPatch } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { AlarmClock, Bot, CalendarClock, ExternalLink } from "lucide-react";
import { recipientOptions, type RecipientOption } from "../../lib/thread-agent.js";
import {
  CHECK_IN_ON_REQUEST_LABEL,
  CHECK_IN_PRESETS,
  activeSnooze,
  checkInChoice,
  localDateTimeToIso,
  nextCheckInLabel,
  snoozePresets,
  whenLabel,
} from "../../lib/todo-ownership.js";
import { L } from "../../lexicon.js";

export interface TodoAssignmentProps {
  todo: Todo;
  agents: readonly AgentCatalogEntryInfo[];
  automationsEnabled: boolean;
  onAssign: (patch: TodoAssignmentPatch) => Promise<void>;
  onOpenWorkThread: (threadId: string) => void;
}

/** Owner options: Me, then enabled agents; a current owner outside that list stays shown. */
export function ownerOptions(
  agents: readonly AgentCatalogEntryInfo[],
  owner: string | undefined,
): RecipientOption[] {
  const options = recipientOptions(agents, L.todoAssignedToMe);
  if (owner && !options.some((option) => option.id === owner)) {
    options.push({ id: owner, name: owner, disabledReason: L.agentUnavailable });
  }
  return options;
}

function OwnerOption({ option, owner }: { option: RecipientOption; owner: string | undefined }) {
  return (
    <option
      value={option.id ?? ""}
      disabled={option.disabledReason !== undefined && option.id !== owner}
      title={option.disabledReason}
    >
      {option.disabledReason ? `${option.name} (${option.disabledReason})` : option.name}
    </option>
  );
}

export function TodoAssignment({
  todo,
  agents,
  automationsEnabled,
  onAssign,
  onOpenWorkThread,
}: TodoAssignmentProps) {
  const owner = todo.owner;
  const options = ownerOptions(agents, owner);
  const choice = checkInChoice(todo.checkIn?.cron);
  const next = nextCheckInLabel(todo.checkIn?.nextRunAt);
  return (
    <section className="todo-detail-section">
      <h3 className="todo-detail-section-title">
        <Bot size={14} /> {L.todoAssignedTo}
      </h3>
      <div className="todo-assign-row">
        <select
          className="recipient-select"
          aria-label={L.todoAssignedTo}
          value={owner ?? ""}
          onChange={(event) => void onAssign({ owner: event.target.value || null })}
        >
          {options.map((option) => (
            <OwnerOption key={option.id ?? ""} option={option} owner={owner} />
          ))}
        </select>
      </div>

      {owner && (
        <>
          <div className="todo-assign-row">
            <CalendarClock size={14} aria-hidden="true" className="todo-assign-icon" />
            <span className="todo-assign-label">{L.todoCheckIn}</span>
            <select
              className="recipient-select"
              aria-label={L.todoCheckIn}
              value={choice === "custom" ? todo.checkIn!.cron : (choice ?? "")}
              onChange={(event) => void onAssign({ checkIn: event.target.value || null })}
            >
              {CHECK_IN_PRESETS.map((preset) => (
                <option key={preset.cron} value={preset.cron}>
                  {preset.label}
                </option>
              ))}
              {choice === "custom" && (
                <option value={todo.checkIn!.cron}>Custom ({todo.checkIn!.cron})</option>
              )}
              <option value="">{CHECK_IN_ON_REQUEST_LABEL}</option>
            </select>
            {todo.work ? (
              <span className="field-hint">{todo.work === "waiting" ? L.todoWaitingOnYou : L.todoWorking}</span>
            ) : (
              next && (
                <span className="field-hint" title={todo.checkIn?.nextRunAt}>
                  {L.todoNextCheckIn} {next}
                </span>
              )
            )}
          </div>
          <TodoSnooze todo={todo} onAssign={onAssign} />
          {todo.backgroundThreadId && (
            <div className="todo-assign-row">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => onOpenWorkThread(todo.backgroundThreadId!)}
              >
                <ExternalLink size={14} /> {L.todoOpenWorkThread}
              </button>
            </div>
          )}
          {!automationsEnabled && <p className="field-hint">{L.todoCheckInsPaused}</p>}
        </>
      )}
    </section>
  );
}

function TodoSnooze({
  todo,
  onAssign,
}: {
  todo: Todo;
  onAssign: (patch: TodoAssignmentPatch) => Promise<void>;
}) {
  const snoozed = activeSnooze(todo.snoozedUntil);
  const [custom, setCustom] = useState("");
  // Cleared only once the server's snooze lands, so a refused one keeps the draft.
  useEffect(() => {
    if (snoozed) setCustom("");
  }, [snoozed]);
  const presets = snoozePresets();

  return (
    <div className="todo-assign-row todo-snooze">
      <AlarmClock size={14} aria-hidden="true" className="todo-assign-icon" />
      <span className="todo-assign-label">{L.todoSnooze}</span>
      {snoozed ? (
        <>
          <span className="todo-snoozed" title={snoozed}>
            {L.todoSnoozedUntil} {whenLabel(snoozed)}
          </span>
          <button type="button" className="btn-secondary" onClick={() => void onAssign({ snoozedUntil: null })}>
            {L.todoUnsnooze}
          </button>
        </>
      ) : (
        <>
          <select
            className="recipient-select"
            aria-label={L.todoSnooze}
            value=""
            onChange={(event) => {
              if (event.target.value) void onAssign({ snoozedUntil: event.target.value });
            }}
          >
            <option value="">{L.todoSnoozeChoose}</option>
            {presets.map((preset) => (
              <option key={preset.label} value={preset.until}>
                {preset.label}
              </option>
            ))}
          </select>
          <input
            type="datetime-local"
            className="field-input todo-snooze-custom"
            aria-label={L.todoSnoozeCustom}
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
          />
          <button
            type="button"
            className="btn-secondary"
            disabled={localDateTimeToIso(custom) === undefined}
            onClick={() => {
              const until = localDateTimeToIso(custom);
              if (until) void onAssign({ snoozedUntil: until });
            }}
          >
            {L.todoSnooze}
          </button>
        </>
      )}
    </div>
  );
}
