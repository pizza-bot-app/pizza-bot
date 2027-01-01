import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ArrowUp, FileText, Loader2, Plus, Square, X } from "lucide-react";
import type { ModelsInfo, ApiClient } from "@/api-client";
import type { AttachmentMeta } from "@pizza-bot/core";
import {
  ATTACHMENT_ACCEPT,
  isImageAttachmentType,
  resolveAttachmentMediaType,
} from "@pizza-bot/core";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import type { PromptHistoryCycler } from "../use-prompt-history.js";
import { reconcileSelectedModel, type ModelFavorites } from "../model-options.js";
import { ModelCombobox } from "./ModelCombobox.js";
import { L } from "../lexicon.js";
import { useAttachmentSrc } from "../attachment-src.js";
import { composerDraftStore } from "../composer-draft-store.js";

export function Composer({
  threadId,
  streaming,
  interrupted,
  onSend,
  onSteerNow,
  onStop,
  queued,
  onCancelQueued,
  models,
  initialModel,
  onModelChange,
  favoriteModels,
  onOpenModelSettings,
  client,
  prefill,
  prefillToken,
  composerRef,
  history,
  recipientName = "Pizza Bot",
  pinnedModel,
  header,
  setup,
}: {
  threadId: string;
  streaming?: boolean;
  interrupted?: boolean;
  onSend: (text: string, model?: string, attachments?: AttachmentMeta[]) => Promise<void>;
  onSteerNow?: (text: string, model?: string, attachments?: AttachmentMeta[]) => Promise<void>;
  onStop?: () => void;
  queued?: string[];
  onCancelQueued?: (index: number) => void;
  models: ModelsInfo;
  initialModel?: string;
  onModelChange?: (modelId: string) => void;
  favoriteModels?: ModelFavorites;
  onOpenModelSettings?: () => void;
  client: ApiClient;
  prefill?: string;
  prefillToken?: number;
  composerRef?: React.RefObject<HTMLTextAreaElement | null>;
  history?: PromptHistoryCycler;
  recipientName?: string;
  /** Shown instead of the model picker when the recipient fixes its own model. */
  pinnedModel?: { id: string; setBy: string };
  /** Optional header strip docked inside the top of the composer card (e.g. To: picker). */
  header?: ReactNode;
  /** Set while no model is connected; `blocked` when sending could not succeed. */
  setup?: { blocked: boolean; onOpen: () => void };
}) {
  const initialDraft = useRef(composerDraftStore.get(threadId)).current;
  const [text, setText] = useState(initialDraft.text);
  const [model, setModel] = useState<string>(initialDraft.model || initialModel || "");
  const localRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = composerRef ?? localRef;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const draftRevision = useRef(0);

  const [attachments, setAttachments] = useState<AttachmentMeta[]>(initialDraft.attachments);
  const [uploading, setUploading] = useState(initialDraft.uploading);
  const [dragOver, setDragOver] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    composerDraftStore.set(threadId, { text, model, attachments });
  }, [attachments, model, text, threadId]);

  useEffect(() => {
    if (model) onModelChange?.(model);
  }, [model, onModelChange]);

  useEffect(
    () =>
      composerDraftStore.subscribe(threadId, () => {
        const draft = composerDraftStore.get(threadId);
        setUploading(draft.uploading);
        setAttachments((current) =>
          sameAttachments(current, draft.attachments) ? current : draft.attachments,
        );
      }),
    [threadId],
  );

  const addFiles = useCallback(
    async (files: File[]) => {
      const accepted = files.filter(
        (f) => resolveAttachmentMediaType(f.type, f.name) !== undefined,
      );
      const rejected = files.length - accepted.length;
      if (rejected > 0) setAttachError(`${rejected} file(s) skipped — unsupported type`);
      if (accepted.length === 0) return;
      if (!composerDraftStore.beginUploads(threadId, accepted.length)) return;
      draftRevision.current += 1;
      await Promise.all(
        accepted.map(async (file) => {
          try {
            const meta = await client.uploadAttachment(file, threadId);
            if (!composerDraftStore.addAttachment(threadId, meta)) {
              // Thread deletion may race an eager upload finishing.
              await client.deleteAttachment(meta.id);
            }
          } catch (err) {
            if (mounted.current) {
              setAttachError(err instanceof Error ? err.message : "upload failed");
            }
          } finally {
            composerDraftStore.finishUpload(threadId);
          }
        }),
      );
    },
    [client, threadId],
  );

  const removeAttachment = (id: string) => {
    // Uploads are eager, so removing an unsent chip must delete its server copy.
    draftRevision.current += 1;
    setAttachments((prev) => prev.filter((a) => a.id !== id));
    composerDraftStore.removeAttachment(threadId, id);
    void client.deleteAttachment(id).catch((err) => {
      setAttachError(err instanceof Error ? err.message : "attachment delete failed");
    });
  };

  // Do not submit while uploads are unresolved; the turn would omit their IDs.
  const sendDisabled =
    setup?.blocked || uploading > 0 || (!text.trim() && attachments.length === 0);

  useEffect(() => {
    setModel((selected) => reconcileSelectedModel(selected || initialModel || "", models));
  }, [initialModel, models]);

  useEffect(() => {
    if (prefillToken === undefined || prefill === undefined) return;
    draftRevision.current += 1;
    setText(prefill);
    const el = textareaRef.current;
    if (el) {
      el.focus();
      const len = prefill.length;
      requestAnimationFrame(() => el.setSelectionRange(len, len));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillToken]);

  async function submit(e?: FormEvent, interrupt = false) {
    e?.preventDefault();
    if (sendDisabled) return;
    const submittedText = text;
    const submittedAttachments = attachments;
    const submittedRevision = draftRevision.current;
    const files = attachments.length > 0 ? attachments : undefined;
    setSubmitError(null);
    setText("");
    setAttachments([]);
    composerDraftStore.clear(threadId);
    setAttachError(null);
    try {
      if (interrupt && onSteerNow) {
        await onSteerNow(submittedText, model || undefined, files);
      } else {
        await onSend(submittedText, model || undefined, files);
      }
      if (submittedText.trim()) history?.addEntry(submittedText);
    } catch (err) {
      if (draftRevision.current === submittedRevision) {
        setText((current) => (current === "" ? submittedText : current));
        setAttachments((current) =>
          current.length === 0 ? submittedAttachments : current,
        );
      }
      setSubmitError(err instanceof Error ? err.message : "message send failed");
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (history && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const empty = text.trim() === "";
      if (e.key === "ArrowUp" && (empty || history.isCycling)) {
        const recalled = history.cycleBack();
        if (recalled !== null) {
          e.preventDefault();
          draftRevision.current += 1;
          setText(recalled);
        }
        return;
      }
      if (e.key === "ArrowDown" && history.isCycling) {
        const recalled = history.cycleForward();
        if (recalled !== null) {
          e.preventDefault();
          draftRevision.current += 1;
          setText(recalled);
        }
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      // Enter must not submit during IME composition.
      if (composing.current || e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (sendDisabled) return;
      submit(undefined, (e.metaKey || e.ctrlKey) && !!streaming);
    }
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  }

  function onDragOver(e: DragEvent<HTMLFormElement>) {
    if (e.dataTransfer?.types?.includes("Files")) {
      e.preventDefault();
      setDragOver(true);
    }
  }
  function onDragLeave(e: DragEvent<HTMLFormElement>) {
    // Moving between children is not leaving the drop target.
    if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
  }
  function onDrop(e: DragEvent<HTMLFormElement>) {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
    setDragOver(false);
  }

  const clearHistoryCursor = useCallback(() => history?.stopCycling(), [history]);

  return (
    <div className="composer-wrap" data-hotkey-zone="chat">
      <div className="composer-inner">
        {queued && queued.length > 0 && (
          <ul className="composer-queued" aria-label="Queued messages">
            {queued.map((q, i) => (
              <li key={i} className="composer-queued-chip" title={q}>
                <span className="composer-queued-text">{q}</span>
                {onCancelQueued && (
                  <button
                    type="button"
                    className="composer-queued-remove"
                    aria-label="Remove queued message"
                    title="Remove queued message"
                    onClick={() => onCancelQueued(i)}
                  >
                    <X size={12} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {setup && (
          <div className="composer-setup" role="status">
            <span>{L.setupNotice}</span>
            <button type="button" className="btn-secondary" onClick={setup.onOpen}>
              {L.setupNoticeAction}
            </button>
          </div>
        )}
        <form
          onSubmit={submit}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          <InputGroup
            className={cn(
              "composer-group flex-col items-stretch rounded-2xl border-border/80 bg-card shadow-xs dark:bg-card",
              // Override InputGroup's has-disabled dim so a disabled Send button doesn't fade the card.
              "has-disabled:[&:not(:has([popover]_:disabled))]:bg-card has-disabled:[&:not(:has([popover]_:disabled))]:opacity-100 dark:has-disabled:[&:not(:has([popover]_:disabled))]:bg-card",
              dragOver && "border-primary bg-accent/30 ring-2 ring-primary/30",
            )}
          >
            {header && (
              <InputGroupAddon
                align="block-start"
                className="cursor-default border-b border-border/60 px-3.5 py-2"
              >
                {header}
              </InputGroupAddon>
            )}

            {(attachments.length > 0 || uploading > 0 || attachError || submitError) && (
              <div className="flex flex-col gap-1.5 px-3 pt-2.5" aria-label="Attachments">
                {(attachments.length > 0 || uploading > 0) && (
                  <AttachmentGroup className="gap-2 py-0">
                    {attachments.map((a) => (
                      <AttachmentChip
                        key={a.id}
                        attachment={a}
                        client={client}
                        onRemove={() => removeAttachment(a.id)}
                      />
                    ))}
                    {Array.from({ length: uploading }).map((_, i) => (
                      <Attachment key={`up_${i}`} size="xs" state="uploading" className="min-w-0">
                        <AttachmentMedia variant="icon">
                          <Loader2 className="size-3.5 animate-spin" />
                        </AttachmentMedia>
                        <AttachmentContent>
                          <AttachmentTitle>Uploading…</AttachmentTitle>
                        </AttachmentContent>
                      </Attachment>
                    ))}
                  </AttachmentGroup>
                )}
                {attachError && (
                  <span className="attachment-error" role="alert">
                    {attachError}
                  </span>
                )}
                {submitError && (
                  <span className="attachment-error" role="alert">
                    {submitError}
                  </span>
                )}
              </div>
            )}

            <InputGroupTextarea
              ref={textareaRef}
              value={text}
              onChange={(e) => {
                draftRevision.current += 1;
                setText(e.target.value);
                clearHistoryCursor();
              }}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              onCompositionStart={() => (composing.current = true)}
              onCompositionEnd={() => (composing.current = false)}
              placeholder={
                interrupted
                  ? "Queue until you respond above…"
                  : streaming
                    ? "Steer… Enter to queue, ⌘/Ctrl+Enter to send now"
                    : `Message ${recipientName}…`
              }
              rows={1}
              className="min-h-10 max-h-44 px-3.5 pt-2.5 pb-1 text-base leading-relaxed md:text-sm"
            />

            <InputGroupAddon
              align="block-end"
              className="cursor-default justify-between gap-2 px-2.5 pt-1 pb-2"
            >
              <div className="composer-tools">
                <InputGroupButton
                  size="icon-sm"
                  variant="ghost"
                  className="rounded-lg text-muted-foreground hover:text-foreground"
                  title="Attach files"
                  aria-label="Attach files"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Plus className="size-4" />
                </InputGroupButton>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={ATTACHMENT_ACCEPT}
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    if (files.length > 0) void addFiles(files);
                    // Browsers suppress change when the same file remains selected.
                    e.target.value = "";
                  }}
                />

                {pinnedModel ? (
                  <span
                    className="composer-model-pinned"
                    title={`Set by ${pinnedModel.setBy}`}
                  >
                    {pinnedModelLabel(pinnedModel.id, models)}
                  </span>
                ) : (
                  <ModelCombobox
                    models={models.models}
                    providerLabels={models.providerLabels}
                    value={model}
                    onChange={setModel}
                    favorites={favoriteModels}
                    onOpenModelSettings={onOpenModelSettings}
                    formatModelLabel={(option) => shortModelName(option.displayName)}
                    formatTriggerLabel={(option) => compactTriggerModelName(option.displayName)}
                  />
                )}
              </div>

              <div className="composer-actions">
                {streaming && onStop && (
                  <InputGroupButton
                    size="icon-sm"
                    variant="secondary"
                    className="rounded-lg text-foreground"
                    onClick={onStop}
                    aria-label="Stop generating"
                    title="Stop generating"
                  >
                    <Square className="size-3.5 fill-current" />
                  </InputGroupButton>
                )}
                <InputGroupButton
                  type="submit"
                  size="icon-sm"
                  variant={sendDisabled ? "secondary" : "default"}
                  disabled={sendDisabled}
                  className={cn(
                    "rounded-lg transition-colors",
                    sendDisabled && "text-muted-foreground opacity-70",
                  )}
                  aria-label={streaming || interrupted ? "Queue message" : "Send message"}
                  title={
                    interrupted
                      ? "Queue until you respond above"
                      : streaming
                        ? "Queue for next turn (⌘/Ctrl+Enter to send now)"
                        : "Send"
                  }
                >
                  <ArrowUp className="size-4" />
                </InputGroupButton>
              </div>
            </InputGroupAddon>
          </InputGroup>
        </form>
      </div>
    </div>
  );
}

// Strips the redundant vendor word from the compact trigger while keeping regional
// prefixes (e.g. "US", "Global") so inference profiles stay distinguishable.
const VENDOR_PREFIX = /\b(?:Anthropic|OpenAI|Google|Amazon|Meta|Mistral|Cohere|DeepSeek)\s+/i;

function shortModelName(displayName: string): string {
  const paren = displayName.indexOf(" (");
  return paren === -1 ? displayName : displayName.slice(0, paren);
}

function compactTriggerModelName(displayName: string): string {
  const base = shortModelName(displayName);
  const trimmed = base.replace(VENDOR_PREFIX, "");
  return trimmed || base;
}

function sameAttachments(left: AttachmentMeta[], right: AttachmentMeta[]): boolean {
  return left.length === right.length && left.every((item, index) => item.id === right[index]?.id);
}

function AttachmentChip({
  attachment,
  client,
  onRemove,
}: {
  attachment: AttachmentMeta;
  client: ApiClient;
  onRemove: () => void;
}) {
  const isImage = isImageAttachmentType(attachment.mediaType);
  const src = useAttachmentSrc(`attachment://${attachment.id}`, client);
  return (
    <Attachment
      size="xs"
      state="done"
      className="min-w-0 max-w-52 bg-secondary/70"
      title={attachment.filename}
    >
      <AttachmentMedia variant={isImage && src ? "image" : "icon"}>
        {isImage && src ? (
          <img src={src} alt={attachment.filename} />
        ) : (
          <FileText />
        )}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{attachment.filename}</AttachmentTitle>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction
          type="button"
          aria-label={`Remove ${attachment.filename}`}
          title="Remove"
          onClick={onRemove}
        >
          <X />
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  );
}

export function pinnedModelLabel(modelId: string, models: ModelsInfo): string {
  const known = models.models.find((option) => option.id === modelId);
  return known ? shortModelName(known.displayName) : modelId;
}
