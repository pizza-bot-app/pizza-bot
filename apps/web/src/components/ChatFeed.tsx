import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEventHandler,
} from "react";
import { ExternalLink, FileText, MessageCircle } from "lucide-react";
import {
  DISMISSED_ANSWER,
  copyTextAt,
  isForkableTurn,
  isQuestionAction,
  questionText,
  rawIndexOf,
  type UIMessageLike,
  type UIPartLike,
} from "@/projection";
import type { HitlDecision } from "@pizza-bot/core";
import { errorMessage, type AgentInfo, type ApiClient } from "@/api-client";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationItem,
  ConversationScrollButton,
  useMessageScroller,
} from "@/components/chat/conversation";
import {
  Message,
  MessageActions,
  MessageContent,
  MessageFooter,
  MessageHeader,
  MessageResponse,
} from "@/components/chat/message";
import {
  Attachment,
  AttachmentContent,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/chat/reasoning";
import {
  Tool,
  ToolHeader,
  ToolContent,
  ToolInput,
  ToolOutput,
  type ToolPart,
} from "@/components/chat/tool";
import {
  Confirmation,
  ConfirmationTitle,
  ConfirmationRequest,
  ConfirmationActions,
  ConfirmationAction,
} from "@/components/chat/confirmation";
import { PartErrorBoundary } from "@/components/PartErrorBoundary";
import { Avatar } from "./Avatar.js";
import { CopyMessageAction } from "./CopyMessageAction.js";
import { ForwardAction } from "./ForwardAction.js";
import {
  ApprovalArgumentEditor,
  ApprovalArguments,
  formatArgumentLabel,
  parseArgumentDraft,
} from "./ApprovalArguments.js";
import { approvalEditState } from "./approval-edit.js";
import { useAttachmentSrc } from "../attachment-src.js";
import { useAgentName } from "./agent-names.js";
import { L } from "../lexicon.js";
import type { RecipientOption } from "../lib/thread-agent.js";

const NO_RECIPIENTS: readonly RecipientOption[] = [];

function subagentTypeOf(input: unknown): string | undefined {
  if (input && typeof input === "object" && "subagent_type" in input) {
    const t = (input as { subagent_type?: unknown }).subagent_type;
    if (typeof t === "string" && t.length > 0) return t;
  }
  return undefined;
}

function hasVisiblePart(part: UIPartLike): boolean {
  if (part.type === "text") return part.text.trim().length > 0;
  if (part.type === "reasoning") return true;
  if (part.type === "source-url") return part.url.length > 0;
  if (part.type === "file") return true;
  return part.type.startsWith("tool-");
}

/** Where a pending thinking indicator belongs during an active stream before assistant output arrives. */
export function pendingAssistantTurn(
  messages: readonly UIMessageLike[],
  streaming: boolean,
  previousReplyId?: string,
): "trailing" | "inline" | null {
  if (!streaming) return null;
  const last = messages.at(-1);
  if (!last || last.role === "user") return "trailing";
  if (previousReplyId !== undefined && last.id === previousReplyId) return "trailing";
  return last.parts.some(hasVisiblePart) ? null : "inline";
}

function PendingThinkingIndicator() {
  return (
    <div
      className="chat-thinking-indicator"
      role="status"
      aria-live="polite"
      data-testid="chat-thinking-indicator"
    >
      <span className="chat-thinking-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="chat-thinking-label">Thinking…</span>
    </div>
  );
}

/** Trailing pending indicator item; omits the header when continuing an assistant group. */
export function PendingAssistantItem({
  assistantName,
  assistantAvatar,
  showAuthor,
}: {
  assistantName: string;
  assistantAvatar?: string;
  showAuthor: boolean;
}) {
  return (
    <ConversationItem
      messageId="__pending-assistant__"
      className={
        showAuthor
          ? "[content-visibility:visible]"
          : "[content-visibility:visible] -mt-3"
      }
    >
      <Message from="assistant">
        {showAuthor && (
          <MessageHeader className="gap-2 px-0">
            <Avatar
              label={assistantName}
              {...(assistantAvatar ? { avatar: assistantAvatar } : {})}
              size={20}
            />
            <span className="message-author-name">{assistantName}</span>
          </MessageHeader>
        )}
        <MessageContent>
          <PendingThinkingIndicator />
        </MessageContent>
      </Message>
    </ConversationItem>
  );
}

export type DecisionHandler = (
  interruptId: string,
  decision: HitlDecision,
  editedArgs?: unknown,
  editedName?: string,
  message?: string,
  /** One per batched action; only questions read theirs. */
  answers?: ReadonlyArray<string | undefined>,
) => Promise<void>;

export interface ChatFeedProps {
  messages: UIMessageLike[];
  client: ApiClient;
  assistant?: Pick<AgentInfo, "name" | "avatar">;
  onDecision?: DecisionHandler;
  /** Without a `recipient`, the copy keeps the conversation's own agent. */
  onFork?: (messageIndex: number, recipient?: RecipientOption) => void;
  forwardTo?: readonly RecipientOption[];
  currentAgentId?: string;
  searchTarget?: { messageId: string; token: number };
  onSearchTargetHandled?: (token: number) => void;
  onSurfacePointerDown?: PointerEventHandler<HTMLDivElement>;
  /** In a work thread every user turn is an internal check-in prompt; fold each so the work is what shows. */
  foldCheckInPrompts?: boolean;
  /** Withholds the copy action from the reply still being written. */
  streaming?: boolean;
  /** The run was started elsewhere, or before a reload, so its thinking can't be timed. */
  joinedRun?: boolean;
}

export function ChatFeed({
  messages,
  client,
  assistant,
  onDecision,
  onFork,
  forwardTo = NO_RECIPIENTS,
  currentAgentId,
  searchTarget,
  onSearchTargetHandled,
  onSurfacePointerDown,
  foldCheckInPrompts = false,
  streaming = false,
  joinedRun = false,
}: ChatFeedProps) {
  const assistantName = assistant?.name ?? "Pizza Bot";
  // An agent without an avatar shows its initials; only the default assistant is 🍕.
  const assistantAvatar = assistant ? assistant.avatar || undefined : "🍕";
  const last = messages.at(-1);
  const lastReplyId = last?.role === "assistant" ? last.id : undefined;
  const [run, setRun] = useState<{ streaming: boolean; previousReplyId?: string; openedOnReplyId?: string }>(
    () => ({ streaming, ...(streaming && lastReplyId ? { openedOnReplyId: lastReplyId } : {}) }),
  );
  if (run.streaming !== streaming) {
    // A run starts streaming before its user message arrives, while the previous reply is still last.
    setRun({ streaming, ...(streaming && lastReplyId ? { previousReplyId: lastReplyId } : {}) });
  }
  const searchTargetsRef = useRef(new Map<string, HTMLElement>());
  const registerSearchTarget = useCallback((messageId: string, element: HTMLElement | null) => {
    if (element) searchTargetsRef.current.set(messageId, element);
    else searchTargetsRef.current.delete(messageId);
  }, []);
  const pendingTurn = pendingAssistantTurn(messages, streaming, run.previousReplyId);
  const showPendingAuthor = last?.role !== "assistant";

  return (
    <Conversation
      className="h-full"
      data-hotkey-zone="chat"
      initial={searchTarget ? false : "smooth"}
      onPointerDown={onSurfacePointerDown}
      tabIndex={-1}
    >
      <SearchTargetScroller
        messages={messages}
        searchTarget={searchTarget}
        searchTargetsRef={searchTargetsRef}
        onSearchTargetHandled={onSearchTargetHandled}
      />
      <ConversationContent>
        {messages.length === 0 && pendingTurn === null ? (
          <ConversationEmptyState
            icon={<MessageCircle size={48} strokeWidth={1} />}
            title="Ask Pizza Bot something"
            description="Type a message below to start the conversation"
          />
        ) : (
          <>
            {messages.map((m, index) => {
              const rawIndex = rawIndexOf(m.id);
              const prev = messages[index - 1];
              const next = messages[index + 1];
              const showAuthor = m.role === "assistant" && prev?.role !== "assistant";
              const isEndOfAssistantGroup = m.role !== "assistant" || next?.role !== "assistant";
              const hasSubstantiveContent = m.parts.some(
                (p) => (p.type === "text" && p.text.trim().length > 0) || p.type === "file",
              );
              const showFork =
                onFork &&
                rawIndex !== null &&
                isForkableTurn(m) &&
                (m.role === "user" || hasSubstantiveContent || isEndOfAssistantGroup);
              const isStreamingReply = streaming && m.role === "assistant" && !next;
              const isInlinePending = pendingTurn === "inline" && !next;
              const partViews = m.parts.map((part, i) => (
                <PartErrorBoundary key={i}>
                  <PartView
                    part={part}
                    isStreaming={
                      isStreamingReply && m.id !== run.previousReplyId && i === m.parts.length - 1
                    }
                    timed={!joinedRun && m.id !== run.openedOnReplyId}
                    literalHtml={m.role === "user"}
                    client={client}
                    onDecision={onDecision}
                    searchTargetMessageId={searchTarget?.messageId}
                    registerSearchTarget={registerSearchTarget}
                  />
                </PartErrorBoundary>
              ));
              const folded = foldCheckInPrompts && m.role === "user";
              const copyText = folded || isStreamingReply ? null : copyTextAt(messages, index);
              // Two deliberate departures from shadcn's example: no `scrollAnchor`, because a queued
              // message would pull readers away from their place; and content-visibility stays off,
              // because estimated heights make search jumps miss and its clipping cuts highlights.
              return (
                <ConversationItem
                  key={m.id}
                  messageId={m.sourceMessageId ?? m.id}
                  className={
                    m.role === "assistant" && prev?.role === "assistant"
                      ? "[content-visibility:visible] -mt-3"
                      : "[content-visibility:visible]"
                  }
                >
                  <Message
                    from={m.role}
                    ref={
                      m.sourceMessageId
                        ? (element) => registerSearchTarget(m.sourceMessageId!, element)
                        : undefined
                    }
                  >
                    {showAuthor && (
                      <MessageHeader className="gap-2 px-0">
                        <Avatar
                          label={assistantName}
                          {...(assistantAvatar ? { avatar: assistantAvatar } : {})}
                          size={20}
                        />
                        <span className="message-author-name">{assistantName}</span>
                      </MessageHeader>
                    )}
                    <MessageContent>
                      {isInlinePending ? (
                        <PendingThinkingIndicator />
                      ) : folded ? (
                        <details className="work-prompt">
                          <summary>Check-in prompt</summary>
                          {partViews}
                        </details>
                      ) : (
                        partViews
                      )}
                    </MessageContent>
                    {(copyText || showFork) && (
                      <MessageFooter className="px-0 pt-0.5">
                        <MessageActions>
                          {copyText && <CopyMessageAction text={copyText} />}
                          {showFork && (
                            <ForwardAction
                              options={forwardTo}
                              {...(currentAgentId ? { currentAgentId } : {})}
                              onForward={(option) => onFork(rawIndex, option)}
                            />
                          )}
                        </MessageActions>
                      </MessageFooter>
                    )}
                  </Message>
                </ConversationItem>
              );
            })}
            {pendingTurn === "trailing" && (
              <PendingAssistantItem
                key="__pending-assistant__"
                assistantName={assistantName}
                {...(assistantAvatar ? { assistantAvatar } : {})}
                showAuthor={showPendingAuthor}
              />
            )}
          </>
        )}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}

function findContainingItemId(
  messages: UIMessageLike[],
  targetMessageId: string,
): string | undefined {
  for (const m of messages) {
    if (m.sourceMessageId === targetMessageId) return m.sourceMessageId;
    if (
      m.parts.some(
        (p) => "resultMessageId" in p && p.resultMessageId === targetMessageId,
      )
    ) {
      return m.sourceMessageId ?? m.id;
    }
  }
  return undefined;
}

function SearchTargetScroller({
  messages,
  searchTarget,
  searchTargetsRef,
  onSearchTargetHandled,
}: {
  messages: UIMessageLike[];
  searchTarget?: { messageId: string; token: number };
  searchTargetsRef: React.RefObject<Map<string, HTMLElement>>;
  onSearchTargetHandled?: (token: number) => void;
}) {
  const { scrollToMessage } = useMessageScroller();

  useEffect(() => {
    if (!searchTarget) return;
    const element = searchTargetsRef.current.get(searchTarget.messageId);
    if (!element) return;
    const itemId = findContainingItemId(messages, searchTarget.messageId);
    let scrollFrame = 0;
    const layoutFrame = window.requestAnimationFrame(() => {
      scrollFrame = window.requestAnimationFrame(() => {
        // Scroll via MessageScroller so its auto-scroll disengages cleanly on same-thread jumps.
        const scrolled =
          itemId !== undefined &&
          scrollToMessage(itemId, { align: "center", behavior: "auto" });
        if (!scrolled || itemId !== searchTarget.messageId) {
          element.scrollIntoView({ behavior: "auto", block: "center" });
        }
        element.classList.remove("search-target-active");
        void element.offsetWidth;
        element.classList.add("search-target-active");
        element.addEventListener(
          "animationend",
          () => element.classList.remove("search-target-active"),
          { once: true },
        );
        onSearchTargetHandled?.(searchTarget.token);
      });
    });
    return () => {
      window.cancelAnimationFrame(layoutFrame);
      window.cancelAnimationFrame(scrollFrame);
    };
  }, [messages, onSearchTargetHandled, scrollToMessage, searchTarget, searchTargetsRef]);

  return null;
}

function PartView({
  part,
  isStreaming,
  timed,
  literalHtml,
  client,
  onDecision,
  searchTargetMessageId,
  registerSearchTarget,
}: {
  part: UIPartLike;
  isStreaming: boolean;
  timed: boolean;
  literalHtml: boolean;
  client: ApiClient;
  onDecision?: DecisionHandler;
  searchTargetMessageId?: string;
  registerSearchTarget: (messageId: string, element: HTMLElement | null) => void;
}) {
  if (part.type === "text") return <MessageResponse literalHtml={literalHtml}>{part.text}</MessageResponse>;

  if (part.type === "reasoning") {
    return (
      <Reasoning isStreaming={isStreaming} timed={timed}>
        <ReasoningTrigger />
        <ReasoningContent>{part.text}</ReasoningContent>
      </Reasoning>
    );
  }

  if (part.type === "source-url") {
    return (
      <a
        className="inline-flex items-center gap-1 text-primary text-sm underline"
        href={part.url}
        target="_blank"
        rel="noreferrer"
      >
        <ExternalLink size={13} /> {part.title ?? part.url}
      </a>
    );
  }

  if (part.type === "file") {
    return <AttachmentPart part={part} client={client} />;
  }

  if (part.type.startsWith("tool-")) {
    if (part.state === "approval-requested") {
      return (
        <InterruptConfirmation
          key={part.toolCallId}
          part={part}
          onDecision={onDecision}
        />
      );
    }

    return (
      <ToolPartView
        part={part}
        targeted={
          part.resultMessageId !== undefined && part.resultMessageId === searchTargetMessageId
        }
        registerSearchTarget={registerSearchTarget}
      />
    );
  }

  return null;
}

function ToolPartView({
  part,
  targeted,
  registerSearchTarget,
}: {
  part: Extract<UIPartLike, { type: `tool-${string}` }>;
  targeted: boolean;
  registerSearchTarget: (messageId: string, element: HTMLElement | null) => void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (targeted) setOpen(true);
  }, [targeted]);

  const toolType = part.type as Extract<ToolPart, { type: `tool-${string}` }>["type"];
  const agentName = useAgentName();
  const delegateId = toolType === "tool-task" ? subagentTypeOf(part.input) : undefined;
  const delegate = delegateId ? agentName(delegateId) : undefined;
  return (
    <div
      className="w-full"
      ref={
        part.resultMessageId
          ? (element) => registerSearchTarget(part.resultMessageId!, element)
          : undefined
      }
    >
      <Tool open={open} onOpenChange={setOpen}>
        <ToolHeader
          type={toolType}
          state={part.state}
          {...(delegate
            ? { title: `Delegate to ${delegate}`, avatar: <Avatar label={delegate} size={18} /> }
            : {})}
        />
        <ToolContent>
          <ToolInput input={part.input ?? {}} />
          <ToolOutput output={part.output} errorText={part.errorText} />
        </ToolContent>
      </Tool>
    </div>
  );
}

function AttachmentPart({
  part,
  client,
}: {
  part: Extract<UIPartLike, { type: "file" }>;
  client: ApiClient;
}) {
  const src = useAttachmentSrc(part.url, client);
  const label = part.filename ?? "attachment";
  if (!src) {
    return (
      <Attachment size="sm" state="idle" className="min-w-0 max-w-xs">
        <AttachmentMedia variant="icon">
          <FileText />
        </AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle>{label}</AttachmentTitle>
        </AttachmentContent>
      </Attachment>
    );
  }
  if (part.mediaType.startsWith("image/")) {
    return (
      <a href={src} target="_blank" rel="noreferrer" className="feed-attachment feed-attachment-image">
        <img src={src} alt={label} />
      </a>
    );
  }
  return (
    <Attachment size="sm" state="done" className="min-w-0 max-w-xs">
      <AttachmentMedia variant="icon">
        <FileText />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{label}</AttachmentTitle>
      </AttachmentContent>
      <AttachmentTrigger asChild>
        <a href={src} download={label} target="_blank" rel="noreferrer" aria-label={`Download ${label}`} />
      </AttachmentTrigger>
    </Attachment>
  );
}

export function InterruptConfirmation({
  part,
  onDecision,
}: {
  part: Extract<UIPartLike, { type: `tool-${string}` }>;
  onDecision?: DecisionHandler;
}) {
  const toolName = part.type.slice("tool-".length);
  const toolLabel = formatArgumentLabel(toolName);
  const [editing, setEditing] = useState(false);
  const [responding, setResponding] = useState(false);
  const originalDraft = JSON.stringify(part.input, null, 2) ?? "null";
  const [draft, setDraft] = useState(originalDraft);
  const [responseDraft, setResponseDraft] = useState("");
  const parsedDraft = useMemo(() => parseArgumentDraft(draft), [draft]);
  const error = parsedDraft.ok ? null : parsedDraft.error;

  const batch = part.batch;
  const isBatch = Array.isArray(batch) && batch.length > 1;
  const allowed = part.allowedDecisions ?? ["approve", "edit", "reject"];
  const canRespond = !isBatch && allowed.includes("respond");
  const canEdit = !isBatch && allowed.includes("edit");
  // A batch is approved or rejected as a whole, whatever each call allows.
  const canApprove = isBatch || allowed.includes("approve");
  const canReject = isBatch || allowed.includes("reject");
  const editState = approvalEditState(originalDraft, draft);
  // A sent decision stays locked: the card unmounts once the interrupt settles.
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();

  const questionCount = isBatch ? batch!.filter(isQuestionAction).length : 0;
  const allQuestions = isBatch && questionCount === batch!.length;
  const [answers, setAnswers] = useState<string[]>([]);
  const setAnswer = (index: number, value: string) =>
    setAnswers((prev) => Object.assign([...prev], { [index]: value }));

  const decide = (
    decision: HitlDecision,
    editedArgs?: unknown,
    editedName?: string,
    message?: string,
    batchAnswers: ReadonlyArray<string | undefined> = answers,
  ) => {
    if (!onDecision || submitting) return;
    setSubmitting(true);
    setSubmitError(undefined);
    Promise.resolve()
      .then(() => onDecision(part.toolCallId, decision, editedArgs, editedName, message, isBatch ? batchAnswers : undefined))
      .catch((err: unknown) => {
        setSubmitting(false);
        setSubmitError(errorMessage(err) || "Could not send your decision.");
      });
  };

  useEffect(() => {
    if (!editing) setDraft(originalDraft);
  }, [editing, originalDraft]);

  const submitEdit = () => {
    if (!parsedDraft.ok) return;
    decide("edit", parsedDraft.value, toolName);
  };

  const revertEdit = () => {
    setDraft(originalDraft);
  };

  const updateDraftValue = (value: unknown) => {
    setDraft(JSON.stringify(value, null, 2) ?? "null");
  };

  const submitRespond = () => {
    if (!responseDraft.trim()) return;
    decide("respond", undefined, undefined, responseDraft.trim());
  };

  if (!isBatch && allowed.length === 1 && allowed[0] === "respond") {
    const question = questionText(part.input);
    return (
      <Confirmation
        approval={{ id: part.toolCallId }}
        state="approval-requested"
        className="hitl-confirmation"
      >
        <ConfirmationTitle className="hitl-confirmation-title">
          <span>{L.agentQuestion}</span>
        </ConfirmationTitle>
        <ConfirmationRequest>
          {question !== undefined ? (
            <p className="hitl-question">{question}</p>
          ) : (
            <ApprovalArguments value={part.input} />
          )}
          <div className="hitl-response-wrap">
            <textarea
              disabled={submitting}
              className="hitl-response-editor"
              rows={3}
              aria-label={L.agentQuestionPlaceholder}
              data-answer-field=""
              value={responseDraft}
              onChange={(e) => setResponseDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submitRespond();
                }
              }}
              placeholder={L.agentQuestionPlaceholder}
            />
          </div>
          {submitError && <p className="hitl-submit-error" role="alert">{submitError}</p>}
          <ConfirmationActions className="hitl-actions">
            <ConfirmationAction disabled={submitting || !responseDraft.trim()} onClick={submitRespond}>
              {L.agentQuestionSend}
            </ConfirmationAction>
            <ConfirmationAction
              variant="outline"
              title="Tell the agent you are not answering"
              disabled={submitting}
              onClick={() => decide("respond", undefined, undefined, DISMISSED_ANSWER)}
            >
              {L.agentQuestionDismiss}
            </ConfirmationAction>
          </ConfirmationActions>
        </ConfirmationRequest>
      </Confirmation>
    );
  }

  const answerField = (index: number, question: string | undefined, args: unknown) => (
    <>
      {question !== undefined ? <p className="hitl-question">{question}</p> : <ApprovalArguments value={args} />}
      <div className="hitl-response-wrap">
        <textarea
          disabled={submitting}
          className="hitl-response-editor"
          rows={2}
          aria-label={question ?? L.agentQuestionPlaceholder}
          data-answer-field=""
          value={answers[index] ?? ""}
          onChange={(e) => setAnswer(index, e.target.value)}
          placeholder={L.agentQuestionPlaceholder}
        />
      </div>
    </>
  );

  if (allQuestions) {
    return (
      <Confirmation approval={{ id: part.toolCallId }} state="approval-requested" className="hitl-confirmation">
        <ConfirmationTitle className="hitl-confirmation-title">
          <span>{L.agentQuestion}</span>
        </ConfirmationTitle>
        <ConfirmationRequest>
          <ul className="approval-batch">
            {batch!.map((call, i) => (
              <li key={i}>{answerField(i, questionText(call.args), call.args)}</li>
            ))}
          </ul>
          {submitError && <p className="hitl-submit-error" role="alert">{submitError}</p>}
          <ConfirmationActions className="hitl-actions">
            <ConfirmationAction
              disabled={submitting || !answers.some((answer) => answer?.trim())}
              onClick={() => decide("respond")}
            >
              {L.agentQuestionSend}
            </ConfirmationAction>
            <ConfirmationAction
              variant="outline"
              title="Tell the agent you are not answering"
              disabled={submitting}
              onClick={() => decide("respond", undefined, undefined, DISMISSED_ANSWER, [])}
            >
              {L.agentQuestionDismiss}
            </ConfirmationAction>
          </ConfirmationActions>
        </ConfirmationRequest>
      </Confirmation>
    );
  }

  return (
    <Confirmation
      approval={{ id: part.toolCallId }}
      state="approval-requested"
      className="hitl-confirmation"
    >
      <ConfirmationTitle className="hitl-confirmation-title">
        <span>
          {isBatch && questionCount > 0 ? (
            <>
              Approve <b>{batch!.length - questionCount}</b> {batch!.length - questionCount === 1 ? "call" : "calls"} and
              answer <b>{questionCount}</b> {questionCount === 1 ? "question" : "questions"}?
            </>
          ) : isBatch ? (
            <>
              Approve <b>{batch!.length}</b> <b>{toolLabel}</b> calls?
            </>
          ) : (
            <>
              {canApprove ? "Approve" : "Review"} <b>{toolLabel}</b>?
            </>
          )}
        </span>
        {toolLabel !== toolName && <code className="hitl-tool-id">{toolName}</code>}
      </ConfirmationTitle>
      <ConfirmationRequest>
        {isBatch && (
          <ul className="approval-batch">
            {batch!.map((call, i) => {
              if (isQuestionAction(call)) return <li key={i}>{answerField(i, questionText(call.args), call.args)}</li>;
              const callLabel = formatArgumentLabel(call.toolName);
              return (
                <li key={i}>
                  <div className="approval-batch-tool">
                    <b>{callLabel}</b>
                    {callLabel !== call.toolName && (
                      <code className="hitl-tool-id">{call.toolName}</code>
                    )}
                  </div>
                  <ApprovalArguments value={call.args} />
                </li>
              );
            })}
          </ul>
        )}
        {!isBatch && !editing && <ApprovalArguments value={part.input} />}
        {editing && (
          <div className="hitl-editor-wrap">
            <ApprovalArgumentEditor
              value={parsedDraft.ok ? parsedDraft.value : part.input}
              rawDraft={draft}
              rawError={error}
              onChange={updateDraftValue}
              onRawChange={setDraft}
            />
          </div>
        )}
        {responding && (
          <div className="hitl-response-wrap">
            <textarea
              disabled={submitting}
              className="hitl-response-editor"
              rows={3}
              value={responseDraft}
              onChange={(e) => setResponseDraft(e.target.value)}
              placeholder="Your response (used as the tool result instead of running the tool)..."
              spellCheck={false}
            />
          </div>
        )}
        {submitError && <p className="hitl-submit-error" role="alert">{submitError}</p>}
        <ConfirmationActions className="hitl-actions">
          {editing && editState.changed && (
            <ConfirmationAction variant="outline" disabled={submitting} onClick={revertEdit}>
              Revert changes
            </ConfirmationAction>
          )}
          {canReject && (
            <ConfirmationAction
              variant="outline"
              disabled={submitting}
              onClick={() => decide("reject")}
            >
              Reject
            </ConfirmationAction>
          )}
          {canRespond && !editing && (
            responding ? (
              <>
                <ConfirmationAction variant="outline" disabled={submitting} onClick={() => setResponding(false)}>
                  Back
                </ConfirmationAction>
                <ConfirmationAction disabled={submitting} onClick={submitRespond}>Send response</ConfirmationAction>
              </>
            ) : (
              <ConfirmationAction variant="outline" disabled={submitting} onClick={() => { setResponding(true); setEditing(false); }}>
                Respond
              </ConfirmationAction>
            )
          )}
          {canEdit && !responding && (
            editing ? (
              editState.changed && (
                <ConfirmationAction disabled={submitting || !parsedDraft.ok} onClick={submitEdit}>
                  {editState.approveLabel}
                </ConfirmationAction>
              )
            ) : (
              <ConfirmationAction variant="outline" disabled={submitting} onClick={() => { setEditing(true); setResponding(false); }}>
                Edit
              </ConfirmationAction>
            )
          )}
          {canApprove && !responding && (!editing || !editState.changed) && (
            <ConfirmationAction disabled={submitting} onClick={() => decide("approve")}>
              Approve
            </ConfirmationAction>
          )}
        </ConfirmationActions>
      </ConfirmationRequest>
    </Confirmation>
  );
}
