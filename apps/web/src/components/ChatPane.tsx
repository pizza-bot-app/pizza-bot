import { useCallback, useMemo, useState, type PointerEvent, type ReactNode } from "react";
import { Square } from "lucide-react";
import type { ModelsInfo, ApiClient } from "@/api-client";
import type { ModelFavorites } from "../model-options.js";
import { useThreadSlice } from "../use-thread-slice.js";
import type { PromptHistoryCycler } from "../use-prompt-history.js";
import { ChatFeed } from "./ChatFeed.js";
import { ChatHeader } from "./ChatHeader.js";
import { WelcomeState } from "./WelcomeState.js";
import { Composer } from "./Composer.js";
import { RunErrorBanner } from "./RunErrorBanner.js";
import { BlankTurnNotice } from "./BlankTurnNotice.js";
import { CutOffRetryNotice } from "./CutOffRetryNotice.js";
import { useHotkey } from "../hotkeys/index.js";
import { RecipientField } from "./RecipientField.js";
import { OPEN_TODO_LABEL, WORK_THREAD_CLOSED, workThreadNotice } from "../lexicon.js";
import { sealPendingApprovals } from "../projection/messages.js";
import type { RecipientOption, ThreadAgent } from "../lib/thread-agent.js";

const INTERACTIVE_CHAT_SELECTOR =
  "a, button, input, textarea, select, [contenteditable='true'], [role='button'], [role='listbox']";

export interface ChatPaneProps {
  threadId: string;
  hydrateOnMount?: boolean;
  onFork?: (threadId: string, messageIndex: number, recipient?: RecipientOption) => void;
  forwardTo?: readonly RecipientOption[];
  /** The thread's own agent; absent for Pizza Bot. */
  currentAgentId?: string;
  agent?: ThreadAgent;
  /** Shows the To: line; `options` with `onChange` make it a picker until the first message. */
  recipient?: {
    options?: readonly RecipientOption[];
    value?: string;
    onChange?: (agentId: string | undefined) => void;
  };
  /** Runs before the thread's first message is sent; a rejection cancels the send. */
  beforeFirstSend?: () => Promise<void>;
  onRename?: (title: string) => Promise<void>;
  models: ModelsInfo;
  initialModel?: string;
  onModelChange?: (modelId: string) => void;
  favoriteModels?: ModelFavorites;
  onOpenModelSettings?: () => void;
  setup?: { blocked: boolean; onOpen: () => void };
  client: ApiClient;
  title?: string;
  composerRef?: React.RefObject<HTMLTextAreaElement | null>;
  onComposerEscape?: () => void;
  history?: PromptHistoryCycler;
  onBack?: () => void;
  headerActions?: ReactNode;
  searchTarget?: { messageId: string; token: number };
  onSearchTargetHandled?: (token: number) => void;
  /** An agent's Todo work thread: read-only, with a way to its Todo; `owned` is false once the Todo has passed to someone else. */
  workThread?: { owned: boolean; onOpenTodo: () => void };
}

export function ChatPane({
  threadId,
  hydrateOnMount,
  onFork,
  forwardTo,
  currentAgentId,
  agent,
  recipient,
  beforeFirstSend,
  onRename,
  models,
  initialModel,
  onModelChange,
  favoriteModels,
  onOpenModelSettings,
  setup,
  client,
  title,
  composerRef,
  onComposerEscape,
  history,
  onBack,
  headerActions,
  searchTarget,
  onSearchTargetHandled,
  workThread,
}: ChatPaneProps) {
  const { messages: liveMessages, status, runId, errorText, errorCode, blankTurn, retryingCutOff, queued, send, steerNow, cancelQueued, retry, stop, decide } =
    useThreadSlice(threadId, hydrateOnMount);
  const closed = workThread !== undefined && !workThread.owned;
  const messages = useMemo(
    () => (closed ? sealPendingApprovals(liveMessages, WORK_THREAD_CLOSED) : liveMessages),
    [closed, liveMessages],
  );
  const [selectedModel, setSelectedModel] = useState(initialModel);
  const trackModel = useCallback(
    (modelId: string) => {
      setSelectedModel(modelId);
      onModelChange?.(modelId);
    },
    [onModelChange],
  );
  const [prefill, setPrefill] = useState<string | undefined>();
  const [prefillToken, setPrefillToken] = useState(0);
  useHotkey("chat.escapeToList", () => onComposerEscape?.(), {
    enabled: !!onComposerEscape,
  });

  const focusChatSurface = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest(INTERACTIVE_CHAT_SELECTOR)) return;
    event.currentTarget.focus({ preventScroll: true });
  }, []);

  const applyPrefill = (prompt: string) => {
    setPrefill(prompt);
    setPrefillToken((t) => t + 1);
  };

  const sendFirstAware = useCallback<typeof send>(
    async (...args) => {
      if (messages.length === 0) await beforeFirstSend?.();
      await send(...args);
    },
    [beforeFirstSend, messages.length, send],
  );
  const recipientEditable = messages.length === 0 && recipient?.onChange !== undefined;
  const headerRecipient =
    recipient && !recipientEditable && agent
      ? { name: agent.name, ...(agent.avatar ? { avatar: agent.avatar } : {}) }
      : undefined;

  const headerTitle = title ?? agent?.name ?? "New Pizza Bot Conversation";
  return (
    <div className="chat-pane-inner" data-testid={`pane-${threadId}`}>
      <ChatHeader
        title={headerTitle}
        {...(headerRecipient ? { recipient: headerRecipient } : {})}
        onRename={onRename}
        onBack={onBack}
        actions={headerActions}
      />
      {messages.length === 0 ? (
        <div
          className="feed-scroll"
          data-hotkey-zone="chat"
          onPointerDown={focusChatSurface}
          tabIndex={-1}
        >
          <WelcomeState agent={agent} onPrefill={applyPrefill} />
        </div>
      ) : (
        <ChatFeed
          messages={messages}
          client={client}
          assistant={agent}
          onDecision={decide}
          onFork={onFork && status !== "streaming" ? (index, to) => onFork(threadId, index, to) : undefined}
          forwardTo={forwardTo}
          currentAgentId={currentAgentId}
          searchTarget={searchTarget}
          onSearchTargetHandled={onSearchTargetHandled}
          onSurfacePointerDown={focusChatSurface}
          foldCheckInPrompts={workThread !== undefined}
          streaming={status === "streaming"}
          joinedRun={runId === undefined}
        />
      )}
      {status === "error" && errorText && (
        <RunErrorBanner
          text={errorText}
          code={errorCode}
          onRetry={!workThread && messages.at(-1)?.role === "user" ? () => retry(selectedModel) : undefined}
        />
      )}
      {status === "idle" && blankTurn && <BlankTurnNotice reason={blankTurn} />}
      {status === "streaming" && retryingCutOff && <CutOffRetryNotice />}
      {workThread ? (
        <WorkThreadNotice
          agentName={agent?.name ?? "the agent"}
          owned={workThread.owned}
          onOpenTodo={workThread.onOpenTodo}
          {...(status === "streaming" ? { onStop: stop } : {})}
        />
      ) : (
        <>
      <Composer
        threadId={threadId}
        streaming={status === "streaming"}
        interrupted={status === "interrupted"}
        onSend={sendFirstAware}
        onSteerNow={steerNow}
        onStop={stop}
        queued={queued}
        onCancelQueued={cancelQueued}
        models={models}
        favoriteModels={favoriteModels}
        onOpenModelSettings={onOpenModelSettings}
        {...(setup ? { setup } : {})}
        initialModel={initialModel}
        onModelChange={trackModel}
        client={client}
        prefill={prefill}
        prefillToken={prefillToken}
        composerRef={composerRef}
        history={history}
        {...(recipient && recipientEditable && recipient.options
          ? {
              header: (
                <RecipientField
                  name={agent?.name ?? "Pizza Bot"}
                  {...(agent?.avatar ? { avatar: agent.avatar } : {})}
                  options={recipient.options}
                  value={recipient.value}
                  onChange={recipient.onChange}
                />
              ),
            }
          : {})}
        {...(agent ? { recipientName: agent.name } : {})}
        {...(agent?.model ? { pinnedModel: { id: agent.model, setBy: agent.name } } : {})}
      />
        </>
      )}
    </div>
  );
}

export function WorkThreadNotice({
  agentName,
  owned,
  onOpenTodo,
  onStop,
}: {
  agentName: string;
  owned: boolean;
  onOpenTodo: () => void;
  /** Present while a check-in runs on this thread. */
  onStop?: () => void;
}) {
  return (
    <div className="work-thread-notice" role="note">
      <span>{workThreadNotice(agentName, owned)}</span>
      <span className="work-thread-notice-actions">
        {onStop && (
          <button type="button" className="btn-secondary" onClick={onStop}>
            <Square size={12} aria-hidden="true" /> Stop
          </button>
        )}
        <button type="button" className="btn-secondary" onClick={onOpenTodo}>
          {OPEN_TODO_LABEL}
        </button>
      </span>
    </div>
  );
}
