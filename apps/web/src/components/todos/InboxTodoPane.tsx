/** A Todo in the Inbox's reading pane; reading it marks it read. */
import { useEffect, useRef, useState } from "react";
import type { Todo, TodoAssignment, TodoPatch } from "@pizza-bot/core";
import { errorMessage, type AgentCatalogEntryInfo } from "@/api-client";
import { useAppToast } from "../AppToast.js";
import { DetailHeader } from "../DetailHeader.js";
import { L } from "../../lexicon.js";
import { localToday } from "../../lib/todo-views.js";
import { TodoDetail, type WorkThreadHint } from "./TodoDetail.js";

interface InboxTodoPaneProps {
  todo: Todo;
  threadTitles: ReadonlyMap<string, string>;
  awaitingThreadIds: ReadonlySet<string>;
  threadActivity?: ReadonlyMap<string, string>;
  agents: readonly AgentCatalogEntryInfo[];
  automationsEnabled: boolean;
  onUpdate: (id: string, patch: TodoPatch & TodoAssignment) => Promise<Todo>;
  onDelete: (id: string) => Promise<boolean>;
  onComment: (id: string, text: string) => Promise<unknown>;
  onOpenThread: (threadId: string, workThread?: WorkThreadHint) => void;
  onBack?: () => void;
  loadTodo?: (id: string) => Promise<Todo>;
}

/** Clears an open Todo's unread once the window is visible; a Todo opened in a hidden window stays unread. */
export function useMarkTodoRead(
  unreadId: string | undefined,
  onUpdate: (id: string, patch: { unread: false }) => Promise<unknown>,
): void {
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  useEffect(() => {
    if (!unreadId) return;
    const markRead = () => {
      if (document.hidden) return false;
      onUpdateRef.current(unreadId, { unread: false }).catch(() => undefined);
      return true;
    };
    if (markRead()) return;
    const onVisible = () => {
      if (markRead()) document.removeEventListener("visibilitychange", onVisible);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [unreadId]);
}

export function InboxTodoPane({
  todo,
  onUpdate,
  onDelete,
  onComment,
  threadActivity,
  onBack,
  ...rest
}: InboxTodoPaneProps) {
  const notify = useAppToast();
  const [today] = useState(() => localToday());
  const report = (title: string, error: unknown) =>
    notify({ title, description: errorMessage(error), tone: "error" });

  useMarkTodoRead(todo.unread ? todo.id : undefined, onUpdate);

  return (
    <div className="inbox-todo-pane">
      {onBack && (
        <DetailHeader
          title={todo.title || L.todo}
          backLabel={`Back to ${L.inboxSection.toLowerCase()}`}
          onBack={onBack}
        />
      )}
      <div className="inbox-todo-scroll">
        <TodoDetail
          key={todo.id}
          todo={todo}
          today={today}
          {...rest}
          {...(threadActivity ? { threadActivity } : {})}
          onUpdate={async (patch) => {
            try {
              await onUpdate(todo.id, patch);
            } catch (error) {
              report("Could not update todo", error);
            }
          }}
          onComment={async (text) => {
            await onComment(todo.id, text);
          }}
          onDelete={async () => {
            await onDelete(todo.id);
          }}
        />
      </div>
    </div>
  );
}
