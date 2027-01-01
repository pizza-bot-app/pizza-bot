import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { HitlDecision, AttachmentMeta } from "@pizza-bot/core";
import type { QuestionAnswer, UIMessageLike } from "@/projection";
import {
  protocolStreamStore as streamStore,
  type ProtocolThreadMeta,
  type ProtocolThreadSlice,
  type SubagentTranscriptHandle,
} from "./protocol-stream-store.js";

export interface ThreadBinding extends ProtocolThreadSlice {
  send: (text: string, model?: string, attachments?: AttachmentMeta[]) => Promise<void>;
  steerNow: (text: string, model?: string, attachments?: AttachmentMeta[]) => Promise<void>;
  cancelQueued: (index: number) => void;
  retry: (model?: string) => Promise<void>;
  stop: () => Promise<void>;
  decide: (
    interruptId: string,
    decision: HitlDecision,
    editedArgs?: unknown,
    editedName?: string,
    message?: string,
    answers?: ReadonlyArray<QuestionAnswer | undefined>,
  ) => Promise<void>;
}

export function useThreadSlice(
  threadId: string,
  hydrateOnMount = false,
): ThreadBinding {
  const slice = useSyncExternalStore(
    useCallback((cb) => streamStore.subscribe(threadId, cb), [threadId]),
    () => streamStore.getSlice(threadId),
    () => streamStore.getSlice(threadId),
  );

  useEffect(() => {
    void streamStore.attach(threadId, hydrateOnMount).catch(() => {
      // The store exposes the error state. A later mount/attach retries it.
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);

  const send = useCallback(
    (text: string, model?: string, attachments?: AttachmentMeta[]) =>
      streamStore.send(threadId, text, model, attachments),
    [threadId],
  );
  const steerNow = useCallback(
    (text: string, model?: string, attachments?: AttachmentMeta[]) =>
      streamStore.steerNow(threadId, text, model, attachments),
    [threadId],
  );
  const cancelQueued = useCallback(
    (index: number) => streamStore.cancelQueued(threadId, index),
    [threadId],
  );
  const retry = useCallback(
    (model?: string) => streamStore.retry(threadId, model),
    [threadId],
  );
  const stop = useCallback(() => streamStore.stop(threadId), [threadId]);
  const decide = useCallback(
    (
      interruptId: string,
      decision: HitlDecision,
      editedArgs?: unknown,
      editedName?: string,
      message?: string,
      answers?: ReadonlyArray<QuestionAnswer | undefined>,
    ) => streamStore.decide(threadId, interruptId, decision, editedArgs, editedName, message, answers),
    [threadId],
  );

  return { ...slice, send, steerNow, cancelQueued, retry, stop, decide };
}

export function useThreadMeta(threadId: string | null): ProtocolThreadMeta {
  return useSyncExternalStore(
    useCallback((cb) => (threadId ? streamStore.subscribe(threadId, cb) : () => {}), [threadId]),
    () => streamStore.getMeta(threadId),
    () => streamStore.getMeta(threadId),
  );
}

export function useSubagentTranscript(
  threadId: string,
  delegationId: string,
  open: boolean,
): UIMessageLike[] | null {
  const [handle, setHandle] = useState<SubagentTranscriptHandle | null>(null);

  // Each scoped SDK projection is ref-counted, so acquire and release it in the
  // same effect: StrictMode's replayed cleanup must not release a live handle.
  useEffect(() => {
    if (!open) return;
    const acquired = streamStore.openSubagentTranscript(threadId, delegationId);
    setHandle(acquired);
    return () => {
      acquired?.release();
      setHandle(null);
    };
  }, [threadId, delegationId, open]);

  return useSyncExternalStore(
    useCallback((cb) => handle?.subscribe(cb) ?? (() => {}), [handle]),
    () => handle?.getMessages() ?? null,
    () => null,
  );
}

export function useKnownThreadIds(): string[] {
  return useSyncExternalStore(
    useCallback((cb) => streamStore.subscribeGlobal(cb), []),
    () => streamStore.knownThreadIds(),
    () => streamStore.knownThreadIds(),
  );
}

export function useRunningThreadIds(): string[] {
  return useSyncExternalStore(
    useCallback((cb) => streamStore.subscribeGlobal(cb), []),
    () => streamStore.runningThreadIds(),
    () => streamStore.runningThreadIds(),
  );
}
