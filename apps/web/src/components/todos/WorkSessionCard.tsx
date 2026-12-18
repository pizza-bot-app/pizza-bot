/** One check-in session on a Todo's timeline, composed from Trace like the Chain of Thought pattern; reads checkpoints, never a stream. */
import { useEffect, useState } from "react";
import type { HitlDecision, TodoWorkState } from "@pizza-bot/core";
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
import { sessionForCheckIn, workSessions, type WorkSession, type WorkStep } from "../../lib/work-sessions.js";
import { InterruptConfirmation } from "../ChatFeed.js";
import { useAppToast } from "../AppToast.js";
import { errorMessage } from "@/api-client";
import { formatArgumentLabel } from "../../lib/utils.js";

interface WorkSessionCardProps {
  threadId: string;
  /** The check-in event whose session this card shows. */
  checkInId: string;
  ownerName: string;
  /** Why the check-in ran, e.g. "asked by you". */
  reason?: string | undefined;
  /** The newest session on the Todo's current work thread, which can still change. */
  live?: boolean;
  /** The Todo's work state, given only to the live session. */
  work?: TodoWorkState | undefined;
  /** How the Todo recorded this check-in ending, when it did not finish normally. */
  outcome?: "failed" | "interrupted" | undefined;
  /** Changes whenever the Todo's history does, so the live session re-reads as it pauses or finishes. */
  version?: string | undefined;
  onOpenTranscript: () => void;
}

export function WorkSessionCard(props: WorkSessionCardProps) {
  const notify = useAppToast();
  const [open, setOpen] = useState(false);
  // Set once the server accepts an answer, so the re-read that follows sees the resumed run.
  const [answered, setAnswered] = useState<{ at: string; interruptId: string } | undefined>();
  const [sending, setSending] = useState(false);
  const snapshot = useSessionSnapshot(
    props.threadId,
    !!props.live || open,
    props.work === "running",
    `${props.version ?? ""}:${props.work ?? ""}:${answered?.at ?? ""}`,
  );
  const session = snapshot.messages ? sessionForCheckIn(workSessions(snapshot.messages), props.checkInId) : undefined;
  const status: SessionStatus | undefined =
    props.outcome === "failed" ? "error" : props.outcome === "interrupted" ? "cut-off" : props.work;
  const pending =
    status === "waiting" && snapshot.pending?.card.toolCallId !== answered?.interruptId ? snapshot.pending : undefined;
  const answer = (decision: HitlDecision, editedArgs?: unknown, editedName?: string, message?: string) => {
    if (!pending || sending) return;
    const interruptId = pending.card.toolCallId;
    setSending(true);
    streamStore
      .answerSnapshot(props.threadId, pending, decision, editedArgs, editedName, message)
      .then(
        () => setAnswered({ at: new Date().toISOString(), interruptId }),
        // The card stays mounted, so what the user typed is still there to send again.
        (error: unknown) => notify({ title: "Could not send your answer", description: errorMessage(error), tone: "error" }),
      )
      .finally(() => setSending(false));
  };
  return (
    <>
      <SessionCard
        {...props}
        open={open}
        onOpenChange={setOpen}
        session={session}
        messages={snapshot.messages}
        loadFailed={snapshot.failed}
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
  pending?: ThreadSnapshot["pending"];
  failed: boolean;
}

// Cards read the checkpoint instead of attaching a stream: each attached thread holds two of the
// six connections a browser allows per host, and a timeline can list many sessions. A running
// one re-reads to show its steps, and a failed read is retried rather than shown as the run failing.
function useSessionSnapshot(threadId: string, enabled: boolean, running: boolean, version: string): SessionSnapshot {
  const [snapshot, setSnapshot] = useState<SessionSnapshot>({ failed: false });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    streamStore.readSnapshot(threadId).then(
      (read) => {
        if (cancelled) return;
        setSnapshot({ messages: read.messages, ...(read.pending ? { pending: read.pending } : {}), failed: false });
        if (running) timer = setTimeout(() => setTick((n) => n + 1), LIVE_REFRESH_MS);
      },
      () => {
        if (cancelled) return;
        setSnapshot((prev) => ({ ...prev, failed: true }));
        timer = setTimeout(() => setTick((n) => n + 1), running ? LIVE_REFRESH_MS : RETRY_MS);
      },
    );
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [threadId, enabled, running, version, tick]);
  return snapshot;
}

function SessionCard({
  ownerName,
  reason,
  open,
  onOpenChange,
  onOpenTranscript,
  session,
  messages,
  loadFailed,
  status,
}: CardProps & {
  session: WorkSession | undefined;
  messages: UIMessageLike[] | undefined;
  loadFailed: boolean;
  status: SessionStatus | undefined;
}) {
  return (
    <Trace>
      <TraceCollapsible open={open} onOpenChange={onOpenChange}>
        <TraceCollapsibleTrigger>
          <SessionLine ownerName={ownerName} reason={reason} steps={session?.steps.length} status={status} />
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="space-y-2">
          {messages === undefined ? (
            <TraceLine status={loadFailed ? "error" : "pending"}>
              <TraceTitle>{loadFailed ? "Could not load this session; retrying…" : "Loading…"}</TraceTitle>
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

export type SessionStatus = "running" | "waiting" | "error" | "cut-off";

const SESSION_VERB: Record<SessionStatus, string> = {
  running: "is working",
  waiting: "is waiting on you",
  error: "stopped with an error",
  "cut-off": "was cut off",
};

const TRACE_STATUS: Record<SessionStatus, "running" | "pending" | "error"> = {
  running: "running",
  waiting: "pending",
  error: "error",
  "cut-off": "error",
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

const LIVE_REFRESH_MS = 2_000;
const RETRY_MS = 10_000;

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
