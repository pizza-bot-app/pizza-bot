import { useState, type ReactNode } from "react";
import type { TodoEvent, TodoWorkState } from "@pizza-bot/core";
import {
  AlarmClock,
  CircleAlert,
  CircleCheck,
  History,
  Mail,
  MessageCircleQuestion,
  ShieldQuestion,
  MessageSquareText,
  PenLine,
  RefreshCw,
  Reply,
  Circle,
  Unplug,
  RotateCcw,
  UserMinus,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { relativeTime } from "../../lib/conversation.js";
import {
  commentsSinceLastCheckIn,
  completedOverUnseenComment,
  todoTimeline,
  type TimelineEntry,
} from "../../lib/todo-ownership.js";
import { L } from "../../lexicon.js";
import { checkInOutcome } from "../../lib/work-sessions.js";
import { WorkSessionCard } from "./WorkSessionCard.js";

const ICONS: Partial<Record<string, LucideIcon>> & Record<TodoEvent["kind"], LucideIcon> = {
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
  interrupted: Unplug,
};

export function TodoTimeline({
  history,
  nameOf,
  onOpenThread,
  liveThreadId,
  work,
  composer,
  heldHint,
}: {
  history: readonly TodoEvent[];
  /** The Todo's current work thread; its newest session shows live. */
  liveThreadId?: string | undefined;
  work?: TodoWorkState | undefined;
  nameOf: (agentId: string) => string;
  onOpenThread: (entry: TimelineEntry & { threadId: string }) => void;
  composer?: ReactNode;
  /** Shown on comments since the owner's last check-in when the owner acts on comments. */
  heldHint?: string | undefined;
}) {
  if (history.length === 0 && !composer) return null;
  const entries = todoTimeline(history, nameOf);
  const held = heldHint ? commentsSinceLastCheckIn(history) : new Set<string>();
  const unseen = completedOverUnseenComment(history);
  return (
    <section className="todo-detail-section">
      <h3 className="todo-detail-section-title">
        <History size={14} /> {L.todoTimeline}
      </h3>
      {composer}
      <ol className="todo-timeline">
        {entries.map((entry) => {
          // A newer server's event kind still renders.
          const Icon = ICONS[entry.kind] ?? Circle;
          if (entry.kind === "check-in" && entry.threadId && entry.workOwner) {
            const threadId = entry.threadId;
            const newest = entries.find((e) => e.kind === "check-in" && e.threadId === threadId)?.id === entry.id;
            const live = newest && threadId === liveThreadId;
            return (
              <li key={entry.id} className="todo-timeline-entry kind-check-in work-session-entry">
                <span className="todo-timeline-text">
                  <WorkSessionCard
                    threadId={threadId}
                    checkInId={entry.id}
                    ownerName={nameOf(entry.workOwner)}
                    reason={entry.checkInReason}
                    live={live}
                    work={live ? work : undefined}
                    outcome={checkInOutcome(history, entry.id)}
                    {...(live ? { version: history.at(-1)?.id } : {})}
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
                {held.has(entry.id) && <span className="todo-timeline-hint">{heldHint}</span>}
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
