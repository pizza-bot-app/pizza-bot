import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { CircleStop, Loader2 } from "lucide-react";
import type { GraphSpec } from "@pizza-bot/core";
import {
  agentNodeNamespace,
  graphLayout,
  graphRequests,
  isQuestionAction,
  parseInterruptActions,
  questionText,
  traversedEdges,
  type GraphNodeRun,
  type GraphRequest,
} from "@/projection";
import type { ApiClient } from "../../api-client.js";
import { graphRunStore, type GraphRunSnapshot } from "../../graph-run-store.js";
import { useAgentTranscript, useGraphRun } from "../../use-graph-run.js";
import { ChatHeader } from "../ChatHeader.js";
import { outputText, SubagentTranscript } from "../ActivityRail.js";
import { MessageResponse } from "@/components/ai-elements/message";
import { GraphCanvas } from "./GraphCanvas.js";
import { GRAPH_NODE_TYPE_LABEL, GRAPH_STATUS_LABEL } from "./graph-labels.js";

type RunPhase = "loading" | "running" | "paused" | "finished" | "stopped" | "error";

const PHASE_LABEL: Record<RunPhase, string> = {
  loading: "Loading",
  running: "Running",
  paused: "Waiting for you",
  finished: "Finished",
  stopped: "Stopped",
  error: "Failed",
};

export function runPhase(run: GraphRunSnapshot): RunPhase {
  if (run.status !== "idle") return run.status === "error" ? "error" : run.status;
  const runs = Object.values(run.runs);
  if (runs.some((r) => r.status === "error")) return "error";
  // A settled run with an unfinished task was cancelled or cut off by a restart.
  return runs.some((r) => r.status === "pending") ? "stopped" : "finished";
}

export function GraphRunPane({
  client,
  threadId,
  graphId,
  title,
  onRename,
  onBack,
  headerActions,
}: {
  client: ApiClient;
  threadId: string;
  graphId: string;
  title: string;
  onRename?: (title: string) => Promise<void>;
  onBack?: () => void;
  headerActions?: ReactNode;
}) {
  const [spec, setSpec] = useState<GraphSpec | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    setSpec(undefined);
    client
      .getThreadGraph(threadId)
      .then((loaded) => !cancelled && setSpec(loaded ?? null))
      .catch(() => !cancelled && setSpec(null));
    return () => {
      cancelled = true;
    };
  }, [client, threadId]);

  const run = useGraphRun(threadId);
  const phase = runPhase(run);
  // The run pane is taller than wide beside its detail panel, so the graph flows down.
  const layout = useMemo(() => (spec ? graphLayout(spec, "down") : null), [spec]);
  const finished = phase === "finished";
  const traversed = useMemo(
    () => (layout ? traversedEdges(run.frames, layout.edges, finished) : new Set<string>()),
    [layout, run.frames, finished],
  );
  const requests = useMemo(() => graphRequests(run.interrupts, run.runs), [run.interrupts, run.runs]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const pausedNode = requests[0]?.nodeId;
  useEffect(() => {
    if (pausedNode) setSelectedId(pausedNode);
  }, [pausedNode]);

  const selectedNode = spec?.nodes.find((node) => node.id === selectedId);
  const selectedRun = selectedId ? run.runs[selectedId] : undefined;

  return (
    <div className="graph-run-pane">
      <ChatHeader
        title={title}
        {...(onRename ? { onRename } : {})}
        {...(onBack ? { onBack } : {})}
        actions={
          <>
            {headerActions}
            <span className={`graph-run-status phase-${phase}`}>
              {phase === "running" && <Loader2 size={13} className="spin" />}
              {PHASE_LABEL[phase]}
            </span>
            {phase === "running" && (
              <button type="button" className="btn-secondary" onClick={() => void graphRunStore.stop(threadId)}>
                <CircleStop size={14} /> Stop
              </button>
            )}
          </>
        }
      />
      {spec === null ? (
        <div className="graph-run-missing">
          Graph <code>{graphId}</code> no longer exists or does not parse, so this run cannot be drawn.
        </div>
      ) : (
        <div className="graph-run-body">
          {layout ? (
            <GraphCanvas
              layout={layout}
              runs={run.runs}
              traversed={traversed}
              finished={finished}
              selectedId={selectedId}
              onSelect={setSelectedId}
            />
          ) : (
            <div className="graph-canvas graph-canvas-loading">
              <Loader2 size={18} className="spin" />
            </div>
          )}
          <aside className="graph-run-side" aria-label="Run details">
            {run.errorText && <div className="graph-run-error">{run.errorText}</div>}
            {requests.map((request) => (
              <RequestCard
                key={request.interruptId}
                threadId={threadId}
                request={request}
                nodeLabel={nodeLabel(spec, request.nodeId)}
              />
            ))}
            {selectedNode ? (
              <NodeDetail
                threadId={threadId}
                label={selectedNode.label ?? selectedNode.id}
                type={selectedNode.type}
                run={selectedRun}
                output={"output" in selectedNode ? run.values[selectedNode.output] : undefined}
              />
            ) : (
              requests.length === 0 && (
                <p className="graph-run-hint">Select a step to see its input and result.</p>
              )
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

function nodeLabel(spec: GraphSpec | null | undefined, nodeId: string | undefined): string | undefined {
  if (!nodeId) return undefined;
  const node = spec?.nodes.find((n) => n.id === nodeId);
  return node?.label ?? nodeId;
}

function ChoiceRequest({
  threadId,
  request,
  nodeLabel,
}: {
  threadId: string;
  request: Extract<GraphRequest, { kind: "human" }> & { choices: string[] };
  nodeLabel: string | undefined;
}) {
  const [picked, setPicked] = useState<number[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = (index: number) =>
    setPicked((prev) =>
      prev.includes(index)
        ? prev.filter((i) => i !== index)
        : request.multiple
          ? [...prev, index].sort((a, b) => a - b)
          : [index],
    );
  const send = async (indexes: number[]) => {
    setBusy(true);
    setError(null);
    try {
      const response = { picked: indexes, ...(note.trim() ? { note: note.trim() } : {}) };
      await graphRunStore.respond(threadId, request.interruptId, response);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  return (
    <form
      className="graph-request"
      onSubmit={(event) => {
        event.preventDefault();
        void send(picked);
      }}
    >
      <div className="graph-request-head">{nodeLabel ?? "Human step"} needs your answer</div>
      <MessageResponse className="graph-request-prompt graph-markdown" literalHtml>
        {request.prompt}
      </MessageResponse>
      {request.choices.length === 0 ? (
        <p className="graph-choices-empty">Nothing to pick from.</p>
      ) : (
        <fieldset className="graph-choices" disabled={busy}>
          <legend className="sr-only">{request.multiple ? "Pick any" : "Pick one"}</legend>
          {request.choices.map((label, index) => (
            <label key={index} className="graph-choice">
              <input
                type={request.multiple ? "checkbox" : "radio"}
                name={`choice-${request.interruptId}`}
                checked={picked.includes(index)}
                onChange={() => toggle(index)}
              />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
      )}
      <textarea
        className="graph-request-input"
        aria-label="Note (optional)"
        placeholder="Note (optional)"
        rows={2}
        value={note}
        disabled={busy}
        onChange={(event) => setNote(event.target.value)}
      />
      {error && <div className="graph-request-error">{error}</div>}
      <div className="graph-request-actions">
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => void send([])}>
          None
        </button>
        <button type="submit" className="btn-primary" disabled={busy || picked.length === 0}>
          {busy ? "Sending…" : picked.length > 0 ? `Send ${picked.length} picked` : "Send"}
        </button>
      </div>
    </form>
  );
}

export function RequestCard({
  threadId,
  request,
  nodeLabel,
}: {
  threadId: string;
  request: GraphRequest;
  nodeLabel: string | undefined;
}) {
  const [answer, setAnswer] = useState("");
  const [answers, setAnswers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  if (request.kind === "human" && request.choices) {
    return <ChoiceRequest threadId={threadId} request={{ ...request, choices: request.choices }} nodeLabel={nodeLabel} />;
  }

  if (request.kind === "human") {
    return (
      <form
        className="graph-request"
        onSubmit={(event) => {
          event.preventDefault();
          if (!answer.trim()) return;
          void act(() => graphRunStore.respond(threadId, request.interruptId, answer.trim()));
        }}
      >
        <div className="graph-request-head">{nodeLabel ?? "Human step"} needs your answer</div>
        <MessageResponse className="graph-request-prompt graph-markdown" literalHtml>
          {request.prompt}
        </MessageResponse>
        <textarea
          className="graph-request-input"
          aria-label="Your answer"
          data-answer-field=""
          rows={3}
          value={answer}
          disabled={busy}
          onChange={(event) => setAnswer(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            } else if (event.key === "Escape") {
              document.querySelector<HTMLElement>('[role="listbox"][aria-label="Conversations"]')?.focus();
            }
          }}
        />
        {error && <div className="graph-request-error">{error}</div>}
        <div className="graph-request-actions">
          <span className="graph-request-hint">
            <kbd>Enter</kbd> sends · <kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line
          </span>
          <button type="submit" className="btn-primary" disabled={busy || !answer.trim()}>
            {busy ? "Sending…" : "Send answer"}
          </button>
        </div>
      </form>
    );
  }

  const { actions } = parseInterruptActions(request.value);
  const interrupt = { id: request.interruptId, value: request.value };
  const approvals = actions.filter((action) => !isQuestionAction(action));
  const answered = actions.every((action, index) => !isQuestionAction(action) || answers[index]?.trim());
  return (
    <div className="graph-request">
      <div className="graph-request-head">
        {nodeLabel ?? "An agent"} {approvals.length > 0 ? "asks to run" : "needs your answer"}
      </div>
      {actions.map((action, index) =>
        isQuestionAction(action) ? (
          <Fragment key={index}>
            <MessageResponse className="graph-request-prompt graph-markdown" literalHtml>
              {questionText(action.args) ?? outputText(action.args)}
            </MessageResponse>
            <textarea
              className="graph-request-input"
              aria-label="Your answer"
              data-answer-field=""
              rows={3}
              value={answers[index] ?? ""}
              disabled={busy}
              onChange={(event) => setAnswers((prev) => Object.assign([...prev], { [index]: event.target.value }))}
            />
          </Fragment>
        ) : (
          <div key={index} className="graph-request-action">
            <code>{action.toolName}</code>
            <pre>{outputText(action.args)}</pre>
          </div>
        ),
      )}
      {error && <div className="graph-request-error">{error}</div>}
      <div className="graph-request-actions">
        {approvals.length === 0 ? (
          <button
            type="button"
            className="btn-primary"
            disabled={busy || !answered}
            onClick={() => void act(() => graphRunStore.decide(threadId, interrupt, "respond", answers))}
          >
            {busy ? "Sending…" : "Send answer"}
          </button>
        ) : (
          <>
        {approvals.every((action) => action.allowedDecisions.includes("reject")) && (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => void act(() => graphRunStore.decide(threadId, interrupt, "reject", answers))}
          >
            Reject
          </button>
        )}
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={() => void act(() => graphRunStore.decide(threadId, interrupt, "approve", answers))}
        >
          Approve
        </button>
          </>
        )}
      </div>
    </div>
  );
}

function NodeDetail({
  threadId,
  label,
  type,
  run,
  output,
}: {
  threadId: string;
  label: string;
  type: keyof typeof GRAPH_NODE_TYPE_LABEL;
  run: GraphNodeRun | undefined;
  output: unknown;
}) {
  return (
    <section className="graph-node-detail">
      <div className="graph-node-detail-head">
        <span className="graph-node-detail-title">{label}</span>
        <span className="graph-node-detail-type">{GRAPH_NODE_TYPE_LABEL[type]}</span>
        <span className={`graph-node-detail-status status-${run?.status ?? "idle"}`}>
          {GRAPH_STATUS_LABEL[run?.status ?? "idle"]}
          {run && run.runs > 1 ? ` · ran ${run.runs}×` : ""}
        </span>
      </div>
      {run?.error && <pre className="graph-node-detail-io error">{run.error}</pre>}
      {type === "agent" && run ? (
        <AgentNodeTranscript threadId={threadId} run={run} output={output} />
      ) : (
        <>
          {hasContent(run?.result) && <Field label="Result" value={run!.result} />}
          {run?.result === undefined && output !== undefined && <Field label="Output" value={output} />}
        </>
      )}
      {run?.input !== undefined && <InputField value={run.input} />}
    </section>
  );
}

function AgentNodeTranscript({
  threadId,
  run,
  output,
}: {
  threadId: string;
  run: GraphNodeRun;
  output: unknown;
}) {
  const namespace = useMemo(() => agentNodeNamespace(run), [run]);
  const messages = useAgentTranscript(threadId, namespace);
  const settled = run.status !== "running";
  if (messages && messages.length > 0) {
    return (
      <div className="graph-node-transcript">
        <SubagentTranscript messages={messages} settled={settled} />
      </div>
    );
  }
  const text = outputText(output);
  if (text) return <Field label="Reply" value={text} />;
  return (
    <div className="graph-node-detail-muted">
      {run.status === "running" ? "Waiting for the agent to report…" : "No transcript available for this run."}
    </div>
  );
}

function hasContent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

/** Prose a node produced: a string, or the `{ [output]: string }` update an llm or agent node returns. */
export function markdownText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.values(value);
  return entries.length === 1 && typeof entries[0] === "string" ? entries[0] : undefined;
}

/** A node's input state, one row per key; prose reads as markdown, everything else as compact JSON. */
export function InputField({ value }: { value: unknown }) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return <Field label="Input" value={value} collapsed />;
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return (
    <details className="graph-node-field">
      <summary>Input</summary>
      {entries.length === 0 ? (
        <p className="graph-node-input-empty">No input.</p>
      ) : (
        <dl className="graph-node-input">
          {entries.map(([key, v]) => (
            <div key={key} className="graph-node-input-row">
              <dt>{key}</dt>
              <dd>
                {typeof v === "string" ? (
                  <MessageResponse className="graph-node-detail-md graph-markdown" literalHtml>
                    {v}
                  </MessageResponse>
                ) : (
                  <code className="graph-node-input-json">{JSON.stringify(v)}</code>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </details>
  );
}

function Field({ label, value, collapsed = false }: { label: string; value: unknown; collapsed?: boolean }) {
  const markdown = markdownText(value);
  return (
    <details className="graph-node-field" open={!collapsed}>
      <summary>{label}</summary>
      {markdown !== undefined ? (
        <MessageResponse className="graph-node-detail-md graph-markdown" literalHtml>
          {markdown}
        </MessageResponse>
      ) : (
        <pre className="graph-node-detail-io">{outputText(value) ?? ""}</pre>
      )}
    </details>
  );
}
