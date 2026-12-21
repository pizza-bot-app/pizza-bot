import { useCallback, useRef } from "react";

export interface ChatFocus {
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
  listRef: React.RefObject<HTMLDivElement | null>;
  focusComposer: () => void;
  focusList: () => void;
}

export function useChatFocus(): ChatFocus {
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // A pending question's answer box takes the keyboard before the composer: it is what the thread waits on.
  const focusComposer = useCallback(() => {
    const answer = document.querySelector<HTMLElement>("[data-answer-field]:not([disabled])");
    (answer ?? composerRef.current)?.focus();
  }, []);

  const focusList = useCallback(() => {
    listRef.current?.focus();
  }, []);

  return { composerRef, listRef, focusComposer, focusList };
}
