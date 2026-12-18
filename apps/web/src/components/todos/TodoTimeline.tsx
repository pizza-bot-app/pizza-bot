import { useState, type ReactNode } from "react";
import type { TodoEvent, TodoWorkState } from "@pizza-bot/core";
import {
  AlarmClock,
  CircleAlert,
  CircleCheck,
  Forward,
  History,
  Mail,
  MessageCircleQuestion,
  ShieldQuestion,
  MessageSquareText,
  PenLine,
  RefreshCw,
  Reply,
  RotateCcw,
  UserMinus,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { relativeTime } from "../../lib/conversation.js";
import { todoTimeline, type TimelineEntry } from "../../lib/todo-ownership.js";
import { L } from "../../lexicon.js";
import { checkInFailed, checkInOrdinal } from "../../lib/work-sessions.js";
import { WorkSessionCard } from "./WorkSessionCard.js";

const ICONS: Record<TodoEvent["kind"], LucideIcon> = {
  assigned: UserPlus,
  unassigned: UserMinus,
  "check-in": RefreshCw,
  progress: PenLine,
  completed: CircleCheck,
  reopened: RotateCcw,
  notified: Mail,
  asked: MessageCircleQuestion,
  approval: ShieldQuestion,
  answered: Reply,
  failed: CircleAlert,
  snoozed: AlarmClock,
  comment: MessageSquareText,
};

export function TodoTimeline({
  history,
  nameOf,
  onOpenThread,
  liveThreadId,
  work,
  composer,
  heldFor,
}: {
  history: readonly TodoEvent[];
  /** The Todo's current work thread; its newest session shows live. */
  liveThreadId?: string | undefined;
  work?: TodoWorkState | undefined;
  nameOf: (agentId: string) => string;
  onOpenThread: (entry: TimelineEntry & { threadId: string }) => void;
  composer?: ReactNode;
  /** The owner's name when it acts on comments; comments since its last check-in wait for it. */
  heldFor?: string | undefined;
}) {
  if (history.length === 0 && !composer) return null;
  const entries = todoTimeline(history, nameOf);
  const held = heldFor ? commentsSinceLastCheckIn(history) : new Set<string>();
  const unseen = completedOverUnseenComment(history);
  const handoffs = new Set(history.filter((e) => e.kind === "assigned" && e.actor !== "user").map((e) => e.id));
  return (
    <section className="todo-detail-section">
      <h3 className="todo-detail-section-title">
        <History size={14} /> {L.todoTimeline}
      </h3>
      {composer}
      <ol className="todo-timeline">
        {entries.map((entry) => {
          const Icon = handoffs.has(entry.id) ? Forward : ICONS[entry.kind];
          const ordinal = entry.kind === "check-in" && entry.threadId && entry.workOwner ? checkInOrdinal(history, entry.id) : undefined;
          if (ordinal !== undefined && ordinal >= 0 && entry.threadId && entry.workOwner) {
            const threadId = entry.threadId;
            const newest = entries.find((e) => e.kind === "check-in" && e.threadId === threadId)?.id === entry.id;
            return (
              <li key={entry.id} className="todo-timeline-entry kind-check-in work-session-entry">
                <span className="todo-timeline-text">
                  <WorkSessionCard
                    threadId={threadId}
                    ordinal={ordinal}
                    ownerName={nameOf(entry.workOwner)}
                    reason={entry.checkInReason}
                    work={newest && threadId === liveThreadId ? work : undefined}
                    failed={checkInFailed(history, entry.id)}
                    version={history.length}
                    onOpenTranscript={() => onOpenThread(entry as TimelineEntry & { threadId: string })}
                  />
                </span>
                <time className="todo-timeline-time" dateTime={entry.at} title={entry.at}>
                  {relativeTime(entry.at)}
                </time>
              </li>
            );
          }
          return (
            <li key={entry.id} className={`todo-timeline-entry kind-${entry.kind}`}>
              <Icon size={14} aria-hidden="true" className="todo-timeline-icon" />
              <span className="todo-timeline-text">
                <EntryText
                  text={entry.text}
                  {...(entry.threadId
                    ? { onOpen: () => onOpenThread(entry as TimelineEntry & { threadId: string }) }
                    : {})}
                />
                {held.has(entry.id) && <span className="todo-timeline-hint">{heldFor} sees this when it’s free</span>}
                {unseen.has(entry.id) && (
                  <span className="todo-timeline-hint">Finished before seeing your comment; reopen it to have that picked up</span>
                )}
              </span>
              <time className="todo-timeline-time" dateTime={entry.at} title={entry.at}>
                {relativeTime(entry.at)}
              </time>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const LONG_ENTRY = 280;

function EntryText({ text, onOpen }: { text: string; onOpen?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > LONG_ENTRY;
  const shown = long && !expanded ? `${text.slice(0, LONG_ENTRY).trimEnd()}…` : text;
  return (
    <>
      {onOpen ? (
        <button type="button" className="todo-timeline-link" onClick={onOpen}>
          {shown}
        </button>
      ) : (
        shown
      )}
      {long && (
        <button type="button" className="todo-timeline-more" onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

function commentsSinceLastCheckIn(history: readonly TodoEvent[]): Set<string> {
  const held = new Set<string>();
  for (let index = history.length - 1; index >= 0; index--) {
    const event = history[index]!;
    if (event.kind === "check-in") break;
    if (event.kind === "comment") held.add(event.id);
  }
  return held;
}

/** Completions an owner made without seeing a comment the user left during that check-in. */
function completedOverUnseenComment(history: readonly TodoEvent[]): Set<string> {
  const unseen = new Set<string>();
  let commentUnseen = false;
  for (const event of history) {
    if (event.kind === "check-in") commentUnseen = false;
    else if (event.kind === "comment" && event.actor === "user") commentUnseen = true;
    else if (event.kind === "completed" && event.actor !== "user" && commentUnseen) unseen.add(event.id);
  }
  return unseen;
}
