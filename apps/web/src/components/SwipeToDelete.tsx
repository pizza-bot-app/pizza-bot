import {
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Trash2 } from "lucide-react";

const ACTION_WIDTH = 76;
const OPEN_THRESHOLD = 32;
const DELETE_THRESHOLD = 96;
const DIRECTION_THRESHOLD = 10;
// A drag must be this much more sideways than vertical, so a slightly diagonal scroll stays a scroll.
const HORIZONTAL_RATIO = 1.5;
const MAX_DRAG = 120;

export type SwipeDeleteOutcome = "closed" | "open" | "delete";

export function swipeDirection(deltaX: number, deltaY: number): "pending" | "horizontal" | "vertical" {
  if (Math.abs(deltaX) < DIRECTION_THRESHOLD && Math.abs(deltaY) < DIRECTION_THRESHOLD) {
    return "pending";
  }
  return Math.abs(deltaX) > HORIZONTAL_RATIO * Math.abs(deltaY) ? "horizontal" : "vertical";
}

export function swipeDeleteOutcome(offset: number): SwipeDeleteOutcome {
  if (offset <= -DELETE_THRESHOLD) return "delete";
  if (offset <= -OPEN_THRESHOLD) return "open";
  return "closed";
}

interface SwipeState {
  pointerId: number;
  startX: number;
  startY: number;
  startOffset: number;
  direction: "pending" | "horizontal" | "vertical";
}

export function SwipeToDelete({
  open,
  label,
  children,
  onOpenChange,
  onDelete,
}: {
  open: boolean;
  label: string;
  children: ReactNode;
  onOpenChange: (open: boolean) => void;
  onDelete: () => void;
}) {
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const dragOffsetRef = useRef<number | null>(null);
  const swipe = useRef<SwipeState | null>(null);
  const suppressClick = useRef(false);
  const restingOffset = open ? -ACTION_WIDTH : 0;
  const offset = dragOffset ?? restingOffset;

  const resetSwipe = () => {
    swipe.current = null;
    dragOffsetRef.current = null;
    setDragOffset(null);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" || event.button !== 0) return;
    // A row's own controls (its action menu) must get their tap, not start a swipe.
    if ((event.target as Element).closest("button, a, [role='menuitem']")) return;
    swipe.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startOffset: restingOffset,
      direction: "pending",
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = swipe.current;
    if (!current || current.pointerId !== event.pointerId) return;

    const deltaX = event.clientX - current.startX;
    const deltaY = event.clientY - current.startY;
    if (current.direction === "pending") {
      current.direction = swipeDirection(deltaX, deltaY);
      if (current.direction === "pending") return;
      // Capturing only once the drag is sideways keeps taps on the row's buttons reaching them.
      if (current.direction === "horizontal") {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    }
    if (current.direction === "vertical") return;

    const nextOffset = Math.max(-MAX_DRAG, Math.min(0, current.startOffset + deltaX));
    dragOffsetRef.current = nextOffset;
    setDragOffset(nextOffset);
  };

  const finishSwipe = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = swipe.current;
    if (!current || current.pointerId !== event.pointerId) return;

    const finalOffset = dragOffsetRef.current ?? current.startOffset;
    const wasHorizontal = current.direction === "horizontal";
    resetSwipe();
    if (!wasHorizontal) return;

    suppressClick.current = true;
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);

    const outcome = swipeDeleteOutcome(finalOffset);
    if (outcome === "delete") {
      onOpenChange(false);
      onDelete();
    } else {
      onOpenChange(outcome === "open");
    }
  };

  return (
    <div
      className={`thread-swipe${open ? " open" : ""}${
        dragOffset !== null ? " dragging" : ""
      }`}
      onClickCapture={(event) => {
        const tapClosesOpenRow =
          open && !(event.target as Element).closest(".thread-swipe-delete");
        if (!suppressClick.current && !tapClosesOpenRow) return;
        event.preventDefault();
        event.stopPropagation();
        suppressClick.current = false;
        if (tapClosesOpenRow) onOpenChange(false);
      }}
    >
      <button
        type="button"
        className="thread-swipe-delete"
        aria-label={`Delete ${label}`}
        aria-hidden={!open}
        tabIndex={open ? 0 : -1}
        onClick={(event) => {
          event.stopPropagation();
          onOpenChange(false);
          onDelete();
        }}
      >
        <Trash2 size={18} />
        <span>Delete</span>
      </button>
      <div
        className="thread-swipe-content"
        style={{ transform: `translate3d(${offset}px, 0, 0)` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishSwipe}
        onPointerCancel={resetSwipe}
      >
        {children}
      </div>
    </div>
  );
}
