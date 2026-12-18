/** A Todo in the Inbox's reading pane; reading it marks it read. */
import { useEffect, useRef, useState } from "react";
import type { Todo, TodoAssignment, TodoPatch } from "@pizza-bot/core";
import { errorMessage, type AgentCatalogEntryInfo, type TodoHistoryPage } from "@/api-client";
import { useAppToast } from "../AppToast.js";
import { localToday } from "../../lib/todo-views.js";
import { TodoDetail, type WorkThreadHint } from "./TodoDetail.js";
import type { TodoGraphOption } from "./TodoAssignment.js";

interface InboxTodoPaneProps {
  todo: Todo;
  threadTitles: ReadonlyMap<string, string>;
  awaitingThreadIds: ReadonlySet<string>;
  threadActivity?: ReadonlyMap<string, string>;
  agents: readonly AgentCatalogEntryInfo[];
  graphs: readonly TodoGraphOption[];
  automationsEnabled: boolean;
  onUpdate: (id: string, patch: TodoPatch & TodoAssignment) => Promise<Todo>;
  onDelete: (id: string) => Promise<boolean>;
  onUnlinkThread: (id: string, threadId: string) => Promise<Todo>;
  onComment: (id: string, text: string) => Promise<unknown>;
  onLoadEarlier?: (id: string, beforeEventId: string) => Promise<TodoHistoryPage>;
  onOpenThread: (threadId: string, workThread?: WorkThreadHint) => void;
  onBack?: () => void;
}

export function InboxTodoPane({
  todo,
  onUpdate,
  onDelete,
  onUnlinkThread,
  onComment,
  onLoadEarlier,
  threadActivity,
  onBack,
  ...rest
}: InboxTodoPaneProps) {
  const notify = useAppToast();
  const [today] = useState(() => localToday());
  const report = (title: string, error: unknown) =>
    notify({ title, description: errorMessage(error), tone: "error" });

  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const openedUnread = todo.unread ? todo.id : undefined;
  useEffect(() => {
    if (openedUnread) onUpdateRef.current(openedUnread, { unread: false }).catch(() => undefined);
  }, [openedUnread]);

  return (
    <div className="inbox-todo-pane">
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
        {...(onLoadEarlier ? { onLoadEarlier: (before: string) => onLoadEarlier(todo.id, before) } : {})}
        onComment={async (text) => {
          await onComment(todo.id, text);
        }}
        onDelete={async () => {
          await onDelete(todo.id);
        }}
        onUnlinkThread={async (threadId) => {
          try {
            await onUnlinkThread(todo.id, threadId);
          } catch (error) {
            report("Could not unlink conversation", error);
          }
        }}
        {...(onBack ? { onBack } : {})}
      />
    </div>
  );
}
