import { useState, type FormEvent } from "react";
import { errorMessage } from "@/api-client";
import { TODO_NOTES_MAX } from "@pizza-bot/core";

/** A comment on the Todo; with an owner, it also wakes the owner to act on it. */
export function TodoCommentBox({
  ownerName,
  waiting = false,
  wakesOwner = false,
  onComment,
}: {
  ownerName?: string | undefined;
  wakesOwner?: boolean;
  /** The owner's question is the one place to reply until it is answered. */
  waiting?: boolean;
  onComment: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setError(null);
    try {
      await onComment(trimmed);
      setText("");
    } catch (caught) {
      setError(errorMessage(caught) ?? "Could not post the comment.");
    } finally {
      setSending(false);
    }
  };

  return (
    <form className="todo-comment-box" onSubmit={(event) => void submit(event)}>
      <textarea
        className="field-input"
        aria-label="Comment"
        rows={2}
        maxLength={TODO_NOTES_MAX}
        disabled={waiting}
        placeholder={
          waiting
            ? `Answer ${ownerName ?? "the owner"}'s question above first`
            : ownerName && wakesOwner
              ? `Comment — ${ownerName} picks it up`
              : "Add a comment"
        }
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit();
        }}
      />
      <div className="todo-comment-actions">
        {error && <span className="field-hint error" role="alert">{error}</span>}
        <button type="submit" className="btn-secondary" disabled={waiting || sending || !text.trim()}>
          Comment
        </button>
      </div>
    </form>
  );
}
