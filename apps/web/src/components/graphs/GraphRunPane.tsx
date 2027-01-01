import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { CircleStop, Loader2 } from "lucide-react";
import { questionChoices, type GraphNodeSpec, type GraphSpec } from "@pizza-bot/core";
import {
  agentNodeNamespace,
  graphLayout,
  graphRequests,
  isAnswered,
  isQuestionAction,
  parseInterruptActions,
  questionText,
  resolveForeachItemLabel,
  traversedEdges,
  typeAnswer,
  type GraphForeachItemRun,
  type GraphNodeRun,
  type GraphRequest,
  type QuestionAnswer,
} from "@/projection";
import type { ApiClient } from "../../api-client.js";
import { graphRunStore, type GraphRunSnapshot } from "../../graph-run-store.js";
import { useAgentTranscript, useGraphRun } from "../../use-graph-run.js";
import { ChatHeader } from "../ChatHeader.js";
import { ChoiceList, QuestionChoicePicker } from "../ChoicePicker.js";
import { L } from "../../lexicon.js";
import { outputText, SubagentTranscript } from "../ActivityRail.js";
import { MessageResponse } from "@/components/chat/message";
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
    () => (layout ? traversedEdges(run.frames, layout.edges, finished, spec) : new Set<string>()),
    [layout, run.frames, finished, spec],
  );
  const requests = useMemo(
    () => graphRequests(run.interrupts, run.runs, spec, run.values),
    [run.interrupts, run.runs, spec, run.values],
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [autoSelectedPause, setAutoSelectedPause] = useState(false);
  const pausedNode = requests[0]?.nodeId;
  useEffect(() => {
    if (pausedNode) {
      setSelectedId(pausedNode);
      setAutoSelectedPause(true);
    }
  }, [pausedNode]);
  useEffect(() => {
    // Once a run with a declared output finishes, reveal the final result instead of
    // leaving the previously auto-selected pause step pinned in the side panel.
    if (finished && spec?.output && autoSelectedPause) {
      setSelectedId(null);
      setAutoSelectedPause(false);
    }
  }, [finished, spec?.output, autoSelectedPause]);

  const handleSelectNode = (nodeId: string) => {
    setSelectedId(nodeId);
    setAutoSelectedPause(false);
  };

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
              onSelect={handleSelectNode}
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
                node={selectedNode}
                spec={spec!}
                values={run.values}
                run={selectedRun}
                output={"output" in selectedNode ? run.values[selectedNode.output] : undefined}
              />
            ) : (
              requests.length === 0 && (
                finished && spec?.output && run.values[spec.output] !== undefined ? (
                  <section className="graph-node-detail">
                    <div className="graph-node-detail-head">
                      <span className="graph-node-detail-title">Result</span>
                      <span className="graph-node-detail-type"><code>{spec.output}</code></span>
                    </div>
                    <Field label="Output" value={run.values[spec.output]} />
                  </section>
                ) : (
                  <p className="graph-run-hint">Select a step to see its input and result.</p>
                )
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
        <p className="choice-empty">Nothing to pick from.</p>
      ) : (
        <ChoiceList
          legend={request.multiple ? "Pick any" : "Pick one"}
          choices={request.choices}
          multiple={request.multiple === true}
          picked={picked}
          disabled={busy}
          onToggle={toggle}
        />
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
  const [answers, setAnswers] = useState<QuestionAnswer[]>([]);
  const setAnswerAt = (index: number, value: QuestionAnswer) =>
    setAnswers((prev) => Object.assign([...prev], { [index]: value }));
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
  const answered = actions.every((action, index) => !isQuestionAction(action) || isAnswered(answers[index]));
  const approvalOwner = `${nodeLabel ?? "An agent"}${request.itemLabel ? ` · ${request.itemLabel}` : ""}`;
  return (
    <div className="graph-request">
      <div className="graph-request-head">
        {approvalOwner} {approvals.length > 0 ? "asks to run" : "needs your answer"}
      </div>
      {actions.map((action, index) => {
        if (!isQuestionAction(action)) {
          return (
            <div key={index} className="graph-request-action">
              <code>{action.toolName}</code>
              <pre>{outputText(action.args)}</pre>
            </div>
          );
        }
        const offered = questionChoices(action.args);
        const question = questionText(action.args) ?? outputText(action.args);
        return (
          <Fragment key={index}>
            <MessageResponse className="graph-request-prompt graph-markdown" literalHtml>
              {question}
            </MessageResponse>
            {offered && (
              <QuestionChoicePicker
                question={question ?? L.agentQuestion}
                offered={offered}
                answer={answers[index]}
                disabled={busy}
                onChange={(answer) => setAnswerAt(index, answer)}
                {...(actions.length === 1
                  ? { onAnswer: (answer) => void act(() => graphRunStore.decide(threadId, interrupt, "respond", [answer])) }
                  : {})}
              />
            )}
            <textarea
              className="graph-request-input"
              aria-label={offered ? L.agentQuestionOther : L.agentQuestionPlaceholder}
              {...(offered ? { placeholder: L.agentQuestionOther } : {})}
              data-answer-field=""
              rows={offered ? 1 : 3}
              value={answers[index]?.text ?? ""}
              disabled={busy}
              onChange={(event) => setAnswerAt(index, typeAnswer(answers[index], offered, event.target.value))}
            />
          </Fragment>
        );
      })}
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
  node,
  spec,
  values,
  run,
  output,
}: {
  threadId: string;
  node: GraphNodeSpec;
  spec: GraphSpec;
  values: Record<string, unknown>;
  run: GraphNodeRun | undefined;
  output: unknown;
}) {
  const label = node.label ?? node.id;
  const cleanedResult = stripInternalKeys(run?.result);
  return (
    <section className="graph-node-detail">
      <div className="graph-node-detail-head">
        <span className="graph-node-detail-title">{label}</span>
        <span className="graph-node-detail-type">{GRAPH_NODE_TYPE_LABEL[node.type]}</span>
        <span className={`graph-node-detail-status status-${run?.status ?? "idle"}`}>
          {GRAPH_STATUS_LABEL[run?.status ?? "idle"]}
          {run && run.runs > 1 ? ` · ran ${run.runs}×` : ""}
        </span>
      </div>
      {run?.error && <pre className="graph-node-detail-io error">{run.error}</pre>}
      {node.type === "agent" && run ? (
        <AgentNodeTranscript threadId={threadId} run={run} output={output} />
      ) : node.type === "foreach" && run ? (
        <ForeachNodeDetail
          threadId={threadId}
          node={node}
          spec={spec}
          values={values}
          run={run}
          output={output}
        />
      ) : (
        <>
          {hasContent(cleanedResult) && <Field label="Result" value={cleanedResult} />}
          {!hasContent(cleanedResult) && output !== undefined && <Field label="Output" value={output} />}
        </>
      )}
      {run?.input !== undefined && <InputField value={run.input} />}
    </section>
  );
}

export function ForeachNodeDetail({
  threadId,
  node,
  spec,
  values,
  run,
  output,
}: {
  threadId: string;
  node: Extract<GraphNodeSpec, { type: "foreach" }>;
  spec: GraphSpec;
  values: Record<string, unknown>;
  run: GraphNodeRun;
  output: unknown;
}) {
  const items = run.items ?? [];
  const progress = run.progress;
  // Only fall back to the node's output list once the current pass has been collected;
  // in a loop, `values[node.output]` still holds the previous pass's results until then.
  const outputList = run.status === "done" && Array.isArray(output) ? output : undefined;
  const summaryParts: string[] = [];
  if (progress) {
    summaryParts.push(`${progress.done + progress.failed}/${progress.total} done`);
    if (progress.failed > 0) summaryParts.push(`${progress.failed} failed`);
    if (progress.paused > 0) summaryParts.push(`${progress.paused} waiting`);
  }
  return (
    <div className="graph-foreach-detail">
      {summaryParts.length > 0 && <div className="graph-foreach-summary">{summaryParts.join(" · ")}</div>}
      {items.length > 0 ? (
        <div className="graph-foreach-items">
          {items.map((item, pos) => (
            <ForeachItemRow
              key={item.taskId}
              threadId={threadId}
              node={node}
              spec={spec}
              values={values}
              item={item}
              position={pos}
              entry={item.index !== undefined && outputList ? outputList[item.index] : undefined}
            />
          ))}
        </div>
      ) : (
        outputList !== undefined && <Field label="Output" value={outputList} />
      )}
    </div>
  );
}

function ForeachItemRow({
  threadId,
  node,
  spec,
  values,
  item,
  position,
  entry,
}: {
  threadId: string;
  node: Extract<GraphNodeSpec, { type: "foreach" }>;
  spec: GraphSpec;
  values: Record<string, unknown>;
  item: GraphForeachItemRun;
  position: number;
  entry: unknown;
}) {
  const itemLabel =
    resolveForeachItemLabel(node.id, item.index ?? position, item.input, spec, values) ??
    `Item #${(item.index ?? position) + 1}`;
  const displayStatus = item.collectedError ? "error" : item.status;
  const statusText = item.collectedError ? "Failed (collected)" : GRAPH_STATUS_LABEL[item.status];
  const itemEntry = extractForeachEntry(node.id, item.result) ?? entry;
  const [expanded, setExpanded] = useState(() => item.status === "paused" || displayStatus === "error");
  useEffect(() => {
    if (item.status === "paused" || displayStatus === "error") setExpanded(true);
  }, [item.status, displayStatus]);
  return (
    <details
      className="graph-node-field graph-foreach-item"
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="graph-foreach-item-head">
        <span className="graph-foreach-item-label">{itemLabel}</span>
        <span className={`graph-node-detail-status status-${displayStatus}`}>{statusText}</span>
      </summary>
      {(item.error ?? item.collectedError) && (
        <pre className="graph-node-detail-io error">{item.error ?? item.collectedError}</pre>
      )}
      {node.do.type === "agent" ? (
        expanded && (
          <AgentNodeTranscript
            threadId={threadId}
            run={{ nodeId: node.id, nodeName: item.nodeName, taskId: item.taskId, status: item.status }}
            output={itemEntry}
          />
        )
      ) : (
        itemEntry !== undefined && <Field label="Result" value={itemEntry} />
      )}
    </details>
  );
}

function extractForeachEntry(nodeId: string, result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const channel = (result as Record<string, unknown>)[`_foreach_${nodeId}`];
  if (channel && typeof channel === "object" && !Array.isArray(channel) && "entry" in channel) {
    return (channel as { entry?: unknown }).entry;
  }
  return undefined;
}

function AgentNodeTranscript({
  threadId,
  run,
  output,
}: {
  threadId: string;
  run: Pick<GraphNodeRun, "nodeId" | "taskId" | "status"> & { nodeName?: string };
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

function stripInternalKeys(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const kept = Object.entries(value).filter(([k]) => !k.startsWith("_"));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** A node's input state, one row per key; prose reads as markdown, everything else as compact JSON. */
export function InputField({ value }: { value: unknown }) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return <Field label="Input" value={value} collapsed />;
  }
  const entries = Object.entries(value).filter(([k, v]) => !k.startsWith("_") && v !== undefined);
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
