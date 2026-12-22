import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { MessageAction } from "@/components/ai-elements/message";
import { useAppToast } from "./AppToast.js";

export function CopyMessageAction({ text }: { text: string }) {
  const notify = useAppToast();
  // A timestamp, so copying again restarts the confirmation.
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const copied = copiedAt !== null;

  useEffect(() => {
    if (copiedAt === null) return;
    const timeout = window.setTimeout(() => setCopiedAt(null), 2000);
    return () => window.clearTimeout(timeout);
  }, [copiedAt]);

  const copy = () => {
    // navigator.clipboard is absent outside secure contexts.
    (navigator.clipboard?.writeText(text) ?? Promise.reject(new Error("Clipboard access is unavailable.")))
      .then(() => setCopiedAt(Date.now()))
      .catch((error: unknown) =>
        notify({
          title: "Couldn’t copy to the clipboard",
          description: error instanceof Error ? error.message : undefined,
          tone: "error",
        }));
  };

  return (
    <>
      <MessageAction
        className="message-action-btn"
        data-copied={copied || undefined}
        size="icon-xs"
        variant="ghost"
        tooltip={copied ? "Copied" : "Copy message"}
        label="Copy message"
        onClick={copy}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </MessageAction>
      <span aria-live="polite" className="sr-only">{copied ? "Copied" : ""}</span>
    </>
  );
}
