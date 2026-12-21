import { useEffect, useEffectEvent } from "react";
import { flushSync } from "react-dom";
import { releaseVelocity, type SwipeSample } from "./lib/swipe-gesture.js";

const DIRECTION_THRESHOLD = 10;
// A drag must be this much more sideways than vertical, so a slightly diagonal scroll stays a scroll.
const HORIZONTAL_RATIO = 1.5;
const COMMIT_FRACTION = 0.35;
/** px/ms: a rightward release at least this fast goes back regardless of distance. */
const FLICK_VELOCITY = 0.3;
const MIN_FLICK_DISTANCE = 24;
const SETTLE_MS = 180;
const ACTIVE_CLASS = "swipe-back-active";
const NO_SWIPE_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false']), [data-no-swipe-back]";

export function swipeBackDirection(deltaX: number, deltaY: number): "pending" | "horizontal" | "vertical" {
  if (Math.abs(deltaX) < DIRECTION_THRESHOLD && Math.abs(deltaY) < DIRECTION_THRESHOLD) {
    return "pending";
  }
  if (deltaX <= 0) return "vertical";
  return deltaX > HORIZONTAL_RATIO * Math.abs(deltaY) ? "horizontal" : "vertical";
}

/** A leftward flick cancels even a long drag; a rightward flick goes back from a short one. */
export function swipeBackCommits(offset: number, velocity: number, width: number): boolean {
  if (velocity <= -FLICK_VELOCITY) return false;
  if (velocity >= FLICK_VELOCITY && offset >= MIN_FLICK_DISTANCE) return true;
  return offset >= width * COMMIT_FRACTION;
}

function startsInHorizontalScroller(target: Element, root: HTMLElement): boolean {
  for (let node: Element | null = target; node && node !== root; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth) continue;
    const { overflowX } = getComputedStyle(node);
    if (overflowX === "auto" || overflowX === "scroll") return true;
  }
  return false;
}

interface SwipeBackState {
  touchId: number;
  startX: number;
  startY: number;
  width: number;
  offset: number;
  samples: SwipeSample[];
  direction: "pending" | "horizontal" | "vertical";
}

/**
 * Drags `element` right to go back. Writes the transform straight to the DOM so a
 * drag never re-renders the host; while active the element carries `swipe-back-active`.
 */
export function useSwipeBack(
  element: HTMLElement | null,
  { enabled, onBack }: { enabled: boolean; onBack: () => void },
): void {
  const goBack = useEffectEvent(onBack);

  useEffect(() => {
    if (!enabled || !element) return;

    let swipe: SwipeBackState | null = null;
    let settleTimer: number | undefined;

    const clearStyles = () => {
      element.classList.remove(ACTIVE_CLASS);
      element.style.transform = "";
      element.style.transition = "";
    };

    const settle = (toOffset: number, then?: () => void) => {
      element.style.transition = `transform ${SETTLE_MS}ms ease-out`;
      element.style.transform = `translate3d(${toOffset}px, 0, 0)`;
      settleTimer = window.setTimeout(() => {
        settleTimer = undefined;
        then?.();
        clearStyles();
      }, SETTLE_MS);
    };

    const trackedTouch = (event: TouchEvent) =>
      swipe ? Array.from(event.changedTouches).find((touch) => touch.identifier === swipe?.touchId) : undefined;

    const onTouchStart = (event: TouchEvent) => {
      // A second finger mid-drag abandons the swipe; nothing else would put the pane back.
      if (swipe?.direction === "horizontal") {
        swipe = null;
        settle(0);
        return;
      }
      swipe = null;
      if (settleTimer !== undefined || event.touches.length !== 1) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(NO_SWIPE_SELECTOR)) return;
      if (window.getSelection()?.isCollapsed === false) return;
      if (startsInHorizontalScroller(target, element)) return;
      const touch = event.touches[0]!;
      swipe = {
        touchId: touch.identifier,
        startX: touch.clientX,
        startY: touch.clientY,
        width: element.clientWidth,
        offset: 0,
        samples: [{ x: touch.clientX, t: event.timeStamp }],
        direction: "pending",
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const touch = trackedTouch(event);
      if (!swipe || !touch) return;
      const deltaX = touch.clientX - swipe.startX;
      if (swipe.direction === "pending") {
        swipe.direction = swipeBackDirection(deltaX, touch.clientY - swipe.startY);
        if (swipe.direction === "horizontal") {
          element.classList.add(ACTIVE_CLASS);
          element.style.transition = "none";
        }
      }
      if (swipe.direction !== "horizontal") return;
      // Holding the page still keeps the feed from scrolling under a sideways drag.
      if (event.cancelable) event.preventDefault();
      swipe.samples.push({ x: touch.clientX, t: event.timeStamp });
      if (swipe.samples.length > 8) swipe.samples.shift();
      swipe.offset = Math.max(0, Math.min(swipe.width, deltaX));
      element.style.transform = `translate3d(${swipe.offset}px, 0, 0)`;
    };

    const onTouchEnd = (event: TouchEvent) => {
      const touch = trackedTouch(event);
      if (!swipe || !touch) return;
      const { direction, offset, width, samples } = swipe;
      swipe = null;
      if (direction !== "horizontal") return;
      const velocity = releaseVelocity([...samples, { x: touch.clientX, t: event.timeStamp }]);
      // Committing the list synchronously keeps the pane from painting back at 0 for a frame.
      if (swipeBackCommits(offset, velocity, width)) settle(width, () => flushSync(goBack));
      else settle(0);
    };

    const onTouchCancel = (event: TouchEvent) => {
      if (!trackedTouch(event)) return;
      const wasHorizontal = swipe?.direction === "horizontal";
      swipe = null;
      if (wasHorizontal) settle(0);
    };

    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: false });
    element.addEventListener("touchend", onTouchEnd);
    element.addEventListener("touchcancel", onTouchCancel);
    return () => {
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchCancel);
      window.clearTimeout(settleTimer);
      clearStyles();
    };
  }, [enabled, element]);
}
