/** One check-in session on a Todo's timeline, composed from Trace like the Chain of Thought pattern; loads its thread only when shown. */
import { useState } from "react";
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
import { useThreadSlice } from "../../use-thread-slice.js";
import { workSessions, type WorkStep } from "../../lib/work-sessions.js";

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
  onOpenTranscript: () => void;
}

export function WorkSessionCard(props: WorkSessionCardProps) {
  const [open, setOpen] = useState(false);
  if (!open && !props.live) {
    return (
      <Trace>
        <TraceCollapsible open={false} onOpenChange={setOpen}>
          <TraceCollapsibleTrigger>
            <SessionLine ownerName={props.ownerName} reason={props.reason} />
          </TraceCollapsibleTrigger>
        </TraceCollapsible>
      </Trace>
    );
  }
  return <LoadedSessionCard {...props} open={open} onOpenChange={setOpen} />;
}

function LoadedSessionCard({
  threadId,
  ordinal,
  ownerName,
  reason,
  live,
  startedAt,
  open,
  onOpenChange,
  onOpenTranscript,
}: WorkSessionCardProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const slice = useThreadSlice(threadId, true);
  const sessions = workSessions(slice.messages);
  const session = sessions[ordinal];
  const newest = ordinal >= sessions.length - 1;
  // A just-started check-in runs before its prompt reaches the transcript; the window keeps a
  // session that never wrote a message from reading as running forever.
  const starting = live && !session && slice.status !== "error" && Date.now() - Date.parse(startedAt) < STARTING_MS;
  const running = (slice.status === "streaming" && newest) || starting;
  const failed = slice.status === "error" && newest;
  return (
    <Trace>
      <TraceCollapsible open={open} onOpenChange={onOpenChange}>
        <TraceCollapsibleTrigger>
          <SessionLine
            ownerName={ownerName}
            reason={reason}
            steps={session?.steps.length}
            status={running ? "running" : failed ? "error" : undefined}
          />
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="space-y-2">
          {!slice.attached && !session ? (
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

function SessionLine({
  ownerName,
  reason,
  steps,
  status,
}: {
  ownerName: string;
  reason?: string | undefined;
  steps?: number | undefined;
  status?: "running" | "error" | undefined;
}) {
  const verb = status === "running" ? "is working" : status === "error" ? "stopped with an error" : "worked";
  const detail = [reason, steps === undefined ? undefined : `${steps} ${steps === 1 ? "step" : "steps"}`]
    .filter(Boolean)
    .join(" · ");
  return (
    <TraceLine status={status}>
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
      <TraceTitle>{step.name}</TraceTitle>
      {step.state === "approval-requested" && <TraceDescription>waiting on you</TraceDescription>}
    </TraceLine>
  );
}
