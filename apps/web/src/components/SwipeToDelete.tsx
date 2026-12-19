import {
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Trash2 } from "lucide-react";

const ACTION_WIDTH = 76;
const OPEN_THRESHOLD = 32;
// Full-swipe delete needs most of the row, so revealing the button and deleting stay far apart.
const DELETE_FRACTION = 0.6;
const MIN_DELETE_DISTANCE = 160;
const FALLBACK_ROW_WIDTH = 320;
const DIRECTION_THRESHOLD = 10;
// A drag must be this much more sideways than vertical, so a slightly diagonal scroll stays a scroll.
const HORIZONTAL_RATIO = 1.5;
/** px/ms: a release at least this fast counts as a flick regardless of distance. */
const FLICK_VELOCITY = 0.3;
const VELOCITY_WINDOW_MS = 100;

export type SwipeDeleteOutcome = "closed" | "open" | "delete";

export function swipeDirection(
  deltaX: number,
  deltaY: number,
  rowOpen: boolean,
): "pending" | "horizontal" | "vertical" {
  if (Math.abs(deltaX) < DIRECTION_THRESHOLD && Math.abs(deltaY) < DIRECTION_THRESHOLD) {
    return "pending";
  }
  // A closed row has nothing to reveal on its left, so a rightward drag (or iOS edge-back) stays a scroll.
  if (!rowOpen && deltaX > 0) return "vertical";
  return Math.abs(deltaX) > HORIZONTAL_RATIO * Math.abs(deltaY) ? "horizontal" : "vertical";
}

export function deleteDistance(rowWidth: number): number {
  return Math.max(MIN_DELETE_DISTANCE, rowWidth * DELETE_FRACTION);
}

/** A flick only ever opens or closes the row; deleting takes a deliberate long drag. */
export function swipeDeleteOutcome(
  offset: number,
  velocity: number,
  rowWidth: number,
): SwipeDeleteOutcome {
  if (velocity >= FLICK_VELOCITY) return "closed";
  if (offset <= -deleteDistance(rowWidth)) return "delete";
  if (velocity <= -FLICK_VELOCITY || offset <= -OPEN_THRESHOLD) return "open";
  return "closed";
}

interface Sample {
  x: number;
  t: number;
}

export function releaseVelocity(samples: readonly Sample[]): number {
  const last = samples.at(-1);
  if (!last) return 0;
  const first = samples.find((sample) => last.t - sample.t <= VELOCITY_WINDOW_MS) ?? last;
  const elapsed = last.t - first.t;
  return elapsed > 0 ? (last.x - first.x) / elapsed : 0;
}

interface SwipeState {
  pointerId: number;
  startX: number;
  startY: number;
  startOffset: number;
  rowWidth: number;
  samples: Sample[];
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
  const [armed, setArmed] = useState(false);
  const armedRef = useRef(false);
  const dragOffsetRef = useRef<number | null>(null);
  const swipe = useRef<SwipeState | null>(null);
  const suppressClick = useRef(false);
  const restingOffset = open ? -ACTION_WIDTH : 0;
  const offset = dragOffset ?? restingOffset;

  const resetSwipe = () => {
    swipe.current = null;
    dragOffsetRef.current = null;
    setDragOffset(null);
    armedRef.current = false;
    setArmed(false);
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
      rowWidth: event.currentTarget.getBoundingClientRect().width || FALLBACK_ROW_WIDTH,
      samples: [{ x: event.clientX, t: event.timeStamp }],
      direction: "pending",
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = swipe.current;
    if (!current || current.pointerId !== event.pointerId) return;

    const deltaX = event.clientX - current.startX;
    const deltaY = event.clientY - current.startY;
    if (current.direction === "pending") {
      current.direction = swipeDirection(deltaX, deltaY, current.startOffset !== 0);
      if (current.direction === "pending") return;
      // Capturing only once the drag is sideways keeps taps on the row's buttons reaching them.
      if (current.direction === "horizontal") {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    }
    if (current.direction === "vertical") return;

    current.samples.push({ x: event.clientX, t: event.timeStamp });
    if (current.samples.length > 8) current.samples.shift();
    const nextOffset = Math.max(-current.rowWidth, Math.min(0, current.startOffset + deltaX));
    const nextArmed = nextOffset <= -deleteDistance(current.rowWidth);
    if (nextArmed && !armedRef.current) navigator.vibrate?.(10);
    armedRef.current = nextArmed;
    setArmed(nextArmed);
    dragOffsetRef.current = nextOffset;
    setDragOffset(nextOffset);
  };

  const finishSwipe = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = swipe.current;
    if (!current || current.pointerId !== event.pointerId) return;

    const finalOffset = dragOffsetRef.current ?? current.startOffset;
    const velocity = releaseVelocity([...current.samples, { x: event.clientX, t: event.timeStamp }]);
    const { rowWidth } = current;
    const wasHorizontal = current.direction === "horizontal";
    resetSwipe();
    if (!wasHorizontal) return;

    suppressClick.current = true;
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);

    const outcome = swipeDeleteOutcome(finalOffset, velocity, rowWidth);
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
      }${armed ? " armed" : ""}`}
      onClickCapture={(event) => {
        if (suppressClick.current) {
          event.preventDefault();
          event.stopPropagation();
          suppressClick.current = false;
          return;
        }
        // React bubbles clicks from portaled menus through this row; only real taps on the row close it.
        const target = event.target as Node;
        const tapClosesOpenRow =
          open &&
          event.currentTarget.contains(target) &&
          !(target instanceof Element && target.closest(".thread-swipe-delete"));
        if (!tapClosesOpenRow) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
      }}
    >
      <button
        type="button"
        className="thread-swipe-delete"
        style={{ width: Math.max(ACTION_WIDTH, -offset) }}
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
