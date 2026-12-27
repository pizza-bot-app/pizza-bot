// Derived from shadcn AI Elements (Chat / MessageScroller) and modified for Pizza Bot OSS.
"use client";

import { Button } from "@/components/ui/button";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  useMessageScrollerScrollable,
} from "@/components/ui/message-scroller";
import { cn } from "@/lib/utils";
import type { UIMessage } from "ai";
import { DownloadIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { useCallback, useState } from "react";

export type ConversationProps = ComponentProps<typeof MessageScroller> & {
  /** `"smooth"` (default) opens at the latest message; `false` skips initial auto-scroll (e.g. search jumps). */
  initial?: "smooth" | "instant" | false;
  resize?: "smooth" | "instant";
};

export const Conversation = ({
  className,
  initial = "smooth",
  resize: _resize,
  children,
  ...props
}: ConversationProps) => {
  // Freeze at mount so clearing a searchTarget never flips "start" -> "end" and overrides scrollIntoView.
  const [defaultPosition] = useState<"start" | "end">(
    initial === false ? "start" : "end"
  );

  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition={defaultPosition}>
      <MessageScroller
        className={cn("relative flex-1 overflow-y-hidden", className)}
        role="log"
        {...props}
      >
        {children}
      </MessageScroller>
    </MessageScrollerProvider>
  );
};

export type ConversationContentProps = ComponentProps<
  typeof MessageScrollerContent
> & {
  scrollClassName?: string;
};

export const ConversationContent = ({
  className,
  scrollClassName,
  ...props
}: ConversationContentProps) => (
  <MessageScrollerViewport
    className={cn("conversation-scroll", scrollClassName)}
  >
    <MessageScrollerContent
      className={cn(
        "mx-auto w-full max-w-3xl gap-5 px-4 pt-5 pb-8 sm:px-6",
        className
      )}
      {...props}
    />
  </MessageScrollerViewport>
);

export const ConversationItem = MessageScrollerItem;

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
  title?: string;
  description?: string;
  icon?: React.ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title = "No messages yet",
  description = "Start a conversation to see messages here",
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1">
          <h3 className="font-medium text-sm">{title}</h3>
          {description && (
            <p className="text-muted-foreground text-sm">{description}</p>
          )}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = ComponentProps<
  typeof MessageScrollerButton
>;

export const ConversationScrollButton = ({
  className,
  ...props
}: ConversationScrollButtonProps) => (
  <MessageScrollerButton
    aria-label="Scroll to latest message"
    className={cn(
      "rounded-full border bg-card/90 shadow-md backdrop-blur-sm hover:bg-muted",
      className
    )}
    direction="end"
    size="icon-sm"
    variant="outline"
    {...props}
  />
);

export { useMessageScroller, useMessageScrollerScrollable };

const getMessageText = (message: UIMessage): string =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

export type ConversationDownloadProps = Omit<
  ComponentProps<typeof Button>,
  "onClick"
> & {
  messages: UIMessage[];
  filename?: string;
  formatMessage?: (message: UIMessage, index: number) => string;
};

const defaultFormatMessage = (message: UIMessage): string => {
  const roleLabel =
    message.role.charAt(0).toUpperCase() + message.role.slice(1);
  return `**${roleLabel}:** ${getMessageText(message)}`;
};

export const messagesToMarkdown = (
  messages: UIMessage[],
  formatMessage: (
    message: UIMessage,
    index: number
  ) => string = defaultFormatMessage
): string => messages.map((msg, i) => formatMessage(msg, i)).join("\n\n");

export const ConversationDownload = ({
  messages,
  filename = "conversation.md",
  formatMessage = defaultFormatMessage,
  className,
  children,
  ...props
}: ConversationDownloadProps) => {
  const handleDownload = useCallback(() => {
    const markdown = messagesToMarkdown(messages, formatMessage);
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [messages, filename, formatMessage]);

  return (
    <Button
      className={cn(
        "absolute top-4 right-4 rounded-full bg-card/90 backdrop-blur-sm hover:bg-muted",
        className
      )}
      onClick={handleDownload}
      size="icon"
      type="button"
      variant="outline"
      {...props}
    >
      {children ?? <DownloadIcon className="size-4" />}
    </Button>
  );
};
