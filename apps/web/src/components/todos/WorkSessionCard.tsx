/** One check-in session on a Todo's timeline, composed from Trace like the Chain of Thought pattern; reads checkpoints, never a stream. */
import { useEffect, useState } from "react";
import type { HitlDecision } from "@pizza-bot/core";
import { Bot, WrenchIcon } from "lucide-react";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import type { UIMessageLike } from "@/projection";
import { protocolStreamStore as streamStore, type ThreadSnapshot } from "../../protocol-stream-store.js";
import { workSessions, type WorkSession, type WorkStep } from "../../lib/work-sessions.js";
import { InterruptConfirmation } from "../ChatFeed.js";
import { useAppToast } from "../AppToast.js";
import { errorMessage } from "@/api-client";
import { formatArgumentLabel } from "../../lib/utils.js";

interface WorkSessionCardProps {
  threadId: string;
  /** Which session of the thread this check-in started. */
  ordinal: number;
  ownerName: string;
  /** Why the check-in ran, e.g. "asked by you". */
  reason?: string | undefined;
  /** The Todo's current work thread, whose newest session may still be running. */
  live: boolean;
  /** When the check-in started. */
  startedAt: string;
  /** The Todo recorded this check-in as failed. */
  failed?: boolean;
  /** Changes whenever the Todo's history does, so a paused or finished session re-reads. */
  version?: number;
  onOpenTranscript: () => void;
}

export function WorkSessionCard(props: WorkSessionCardProps) {
  const notify = useAppToast();
  const [open, setOpen] = useState(false);
  // An answer resumes the run; re-reading from then on picks it up running.
  const [answered, setAnswered] = useState<{ at: string; interruptId: string } | undefined>();
  const answeredAt = answered?.at;
  const snapshot = useSessionSnapshot(
    props.threadId,
    props.live || open,
    props.live,
    answeredAt ?? props.startedAt,
    `${props.version ?? ""}:${answeredAt ?? ""}`,
  );
  const session = snapshot.messages ? workSessions(snapshot.messages)[props.ordinal] : undefined;
  const status = props.failed ? "error" : sessionStatus(snapshot, props.live, session !== undefined, props.startedAt);
  const pending =
    status === "waiting" && snapshot.pending?.card.toolCallId !== answered?.interruptId ? snapshot.pending : undefined;
  const answer = (decision: HitlDecision, editedArgs?: unknown, editedName?: string, message?: string) => {
    if (!pending) return;
    setAnswered({ at: new Date().toISOString(), interruptId: pending.card.toolCallId });
    streamStore.answerSnapshot(props.threadId, pending, decision, editedArgs, editedName, message).catch((error: unknown) => {
      setAnswered(undefined);
      notify({ title: "Could not send your answer", description: errorMessage(error), tone: "error" });
    });
  };
  return (
    <>
      <SessionCard
        {...props}
        open={open}
        onOpenChange={setOpen}
        session={session}
        loaded={snapshot.messages !== undefined || snapshot.failed}
        status={status}
      />
      {pending && (
        <div className="work-session-pending">
          <InterruptConfirmation
            key={pending.card.toolCallId}
            part={pending.card}
            onDecision={(_interruptId, decision, editedArgs, editedName, message) =>
              answer(decision, editedArgs, editedName, message)
            }
          />
        </div>
      )}
    </>
  );
}

type CardProps = WorkSessionCardProps & { open: boolean; onOpenChange: (open: boolean) => void };

interface SessionSnapshot {
  messages?: UIMessageLike[];
  phase?: ThreadSnapshot["phase"];
  pending?: ThreadSnapshot["pending"];
  failed: boolean;
}

// Cards read the checkpoint instead of attaching a stream: each attached thread holds two of the
// six connections a browser allows per host, and a timeline can list many sessions. The live one
// re-reads while it runs.
function useSessionSnapshot(
  threadId: string,
  enabled: boolean,
  live: boolean,
  startedAt: string,
  version: number | string | undefined,
): SessionSnapshot {
  const [snapshot, setSnapshot] = useState<SessionSnapshot>({ failed: false });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    streamStore.readSnapshot(threadId).then(
      (read) => {
        if (cancelled) return;
        setSnapshot({ messages: read.messages, phase: read.phase, ...(read.pending ? { pending: read.pending } : {}), failed: false });
        if (live && (read.phase === "running" || startingWindow(startedAt))) {
          timer = setTimeout(() => setTick((n) => n + 1), LIVE_REFRESH_MS);
        }
      },
      () => !cancelled && setSnapshot((prev) => ({ ...prev, failed: true })),
    );
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [threadId, enabled, live, startedAt, version, tick]);
  return snapshot;
}

/** A session reads as working or waiting only while it is the Todo's live one. */
export function sessionStatus(
  snapshot: Pick<SessionSnapshot, "phase" | "failed">,
  live: boolean,
  hasSession: boolean,
  startedAt: string,
  now = Date.now(),
): SessionStatus | undefined {
  if (snapshot.failed) return "error";
  if (!live) return undefined;
  if (snapshot.phase === "waiting") return "waiting";
  if (snapshot.phase === "running") return "running";
  // Before the first read, a just-started check-in has written nothing yet; the window keeps
  // one whose state cannot be read from reading as running forever.
  if (snapshot.phase === undefined && !hasSession && startingWindow(startedAt, now)) return "running";
  return undefined;
}

function startingWindow(startedAt: string, now = Date.now()): boolean {
  return now - Date.parse(startedAt) < STARTING_MS;
}

function SessionCard({
  ownerName,
  reason,
  open,
  onOpenChange,
  onOpenTranscript,
  session,
  loaded,
  status,
}: CardProps & { session: WorkSession | undefined; loaded: boolean; status: SessionStatus | undefined }) {
  return (
    <Trace>
      <TraceCollapsible open={open} onOpenChange={onOpenChange}>
        <TraceCollapsibleTrigger>
          <SessionLine ownerName={ownerName} reason={reason} steps={session?.steps.length} status={status} />
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="space-y-2">
          {!loaded ? (
            <TraceLine status="pending">
              <TraceTitle>Loading…</TraceTitle>
            </TraceLine>
          ) : session && session.steps.length > 0 ? (
            session.steps.map((step) => <StepLine key={step.id} step={step} />)
          ) : (
            <TraceLine>
              <TraceTitle>No tool calls</TraceTitle>
            </TraceLine>
          )}
          {session?.summary && <p className="work-session-summary">{session.summary}</p>}
          <button type="button" className="todo-timeline-link" onClick={onOpenTranscript}>
            Open full transcript
          </button>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

export type SessionStatus = "running" | "waiting" | "error";

const SESSION_VERB: Record<SessionStatus, string> = {
  running: "is working",
  waiting: "is waiting on you",
  error: "stopped with an error",
};

const TRACE_STATUS: Record<SessionStatus, "running" | "pending" | "error"> = {
  running: "running",
  waiting: "pending",
  error: "error",
};

function SessionLine({
  ownerName,
  reason,
  steps,
  status,
}: {
  ownerName: string;
  reason?: string | undefined;
  steps?: number | undefined;
  status?: SessionStatus | undefined;
}) {
  const verb = status ? SESSION_VERB[status] : "worked";
  const detail = [reason, steps === undefined ? undefined : `${steps} ${steps === 1 ? "step" : "steps"}`]
    .filter(Boolean)
    .join(" · ");
  return (
    <TraceLine status={status ? TRACE_STATUS[status] : undefined}>
      <TraceIcon>
        <Bot />
      </TraceIcon>
      <TraceTitle>
        {ownerName} {verb}
      </TraceTitle>
      {detail && <TraceDescription>{detail}</TraceDescription>}
    </TraceLine>
  );
}

const STARTING_MS = 60_000;
const LIVE_REFRESH_MS = 2_000;

const STEP_STATUS: Record<WorkStep["state"], "running" | "error" | "pending" | undefined> = {
  "input-streaming": "running",
  "input-available": "running",
  "approval-requested": "pending",
  "approval-responded": undefined,
  "output-available": undefined,
  "output-denied": "error",
  "output-error": "error",
};

function StepLine({ step }: { step: WorkStep }) {
  return (
    <TraceLine status={STEP_STATUS[step.state]}>
      <TraceIcon>
        <WrenchIcon />
      </TraceIcon>
      <TraceTitle title={step.name}>{formatArgumentLabel(step.name)}</TraceTitle>
      {step.state === "approval-requested" && <TraceDescription>waiting on you</TraceDescription>}
    </TraceLine>
  );
}
