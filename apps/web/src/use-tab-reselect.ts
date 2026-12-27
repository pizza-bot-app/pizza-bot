import { createContext, useContext, useEffect, useEffectEvent, useRef } from "react";

/** Increments each time the user taps the navigation destination already in view. */
export const TabReselectContext = createContext(0);

/** Detail views a reselect may close; an open editor stays put so a stray tap can't discard edits. */
export function popsOnReselect(selection: { mode: string } | null): boolean {
  return selection !== null && selection.mode === "view";
}

/**
 * Runs `onReselect` for each reselect after mount. Modules remount on every view
 * switch, so the token they mount with is stale and must not fire.
 */
export function useTabReselect(onReselect: () => void): void {
  const token = useContext(TabReselectContext);
  const seen = useRef(token);
  const reselect = useEffectEvent(onReselect);

  useEffect(() => {
    if (token === seen.current) return;
    seen.current = token;
    reselect();
  }, [token]);
}
