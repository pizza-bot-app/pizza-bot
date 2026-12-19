import { useEffect, useMemo, useState } from "react";
import { Sparkles, Trash2 } from "lucide-react";
import type { GraphSpec } from "@pizza-bot/core";
import { errorMessage, type GraphDraft } from "@/api-client";
import { graphLayout } from "@/projection";
import { L } from "../../lexicon.js";
import { useAppToast } from "../AppToast.js";
import { DetailHeader } from "../DetailHeader.js";
import { GraphCanvas } from "./GraphCanvas.js";
import { checkGraphText, formatGraphJson } from "./graph-editor.js";

export interface GraphEditorProps {
  graph: GraphSpec | null;
  takenIds: ReadonlySet<string>;
  onSave: (spec: GraphSpec) => Promise<void>;
  onGenerate: (prompt: string) => Promise<GraphDraft>;
  /** Offered only when editing a saved graph; the caller confirms first. */
  onDelete?: () => void;
  onCancel: () => void;
}

const PLACEHOLDER = formatGraphJson({
  id: "my-graph",
  name: "My Graph",
  nodes: [{ id: "summarize", type: "llm", prompt: "Summarize {{input.text}}", output: "summary" }],
  edges: [
    { from: "start", to: "summarize" },
    { from: "summarize", to: "end" },
  ],
});

// Keep in sync with the .graph-editor-split media query in styles.css.
const SPLIT_QUERY = "(min-width: 1200px)";

function useMatchesMedia(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** Edits a graph as its JSON spec, previewing the last version that validated. */
export function GraphEditor({ graph, takenIds, onSave, onGenerate, onDelete, onCancel }: GraphEditorProps) {
  const notify = useAppToast();
  const isNew = graph === null;

  // Parent keys the editor by graph id; the text seeds only on mount.
  const [text, setText] = useState(() => (graph ? formatGraphJson(graph) : ""));
  const [genPrompt, setGenPrompt] = useState("");
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = useMemo(
    () => checkGraphText(text, { ...(graph ? { fixedId: graph.id } : {}), takenIds }),
    [text, graph, takenIds],
  );
  const [lastValid, setLastValid] = useState<GraphSpec | null>(graph);
  if (check.spec && check.spec !== lastValid) setLastValid(check.spec);
  const preview = check.spec ?? lastValid;
  // A half-width pane is tall and narrow, so the diagram flows down there instead of across.
  const split = useMatchesMedia(SPLIT_QUERY);
  const layout = useMemo(() => (preview ? graphLayout(preview, split ? "down" : "right") : null), [preview, split]);

  const canSave = check.spec !== null && !saving && !generating;

  const handleGenerate = async () => {
    if (!genPrompt.trim() || generating) return;
    setGenerating(true);
    setError(null);
    try {
      const draft = await onGenerate(genPrompt.trim());
      setText(formatGraphJson(draft.spec));
      if (draft.errors.length > 0) {
        setError("The draft still has problems the model could not fix. Edit the spec below to resolve them.");
      }
    } catch (e) {
      setError(errorMessage(e) ?? "Generate failed");
    } finally {
      setGenerating(false);
    }
  };

  const handleSave = async () => {
    if (!check.spec || !canSave) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(check.spec);
      notify({ title: isNew ? "Graph created" : "Graph saved", tone: "success" });
    } catch (e) {
      setError(errorMessage(e) ?? "Save failed");
      notify({ title: "Could not save graph", description: errorMessage(e), tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  const editorTitle = isNew ? "New graph" : `Edit ${graph.name}`;

  return (
    <div className="resource-editor graph-editor">
      <DetailHeader
        inline
        title={editorTitle}
        backLabel={`Back to ${L.graphsSection.toLowerCase()}`}
        onBack={onCancel}
      />
      <header className="resource-editor-head">
        <h2 className="resource-editor-title">{editorTitle}</h2>
      </header>

      <div className="resource-editor-body">
        {isNew && (
          <div className="resource-generate">
            <span className="field-label">
              <Sparkles size={14} /> Generate with AI
            </span>
            <textarea
              className="field-input"
              rows={3}
              value={genPrompt}
              onChange={(e) => setGenPrompt(e.target.value)}
              placeholder="Describe the workflow, e.g. “given input.topic, search the news, summarize the top stories, and ask me before emailing the summary”"
              disabled={generating}
            />
            <button
              type="button"
              className="btn-secondary resource-generate-btn"
              onClick={() => void handleGenerate()}
              disabled={!genPrompt.trim() || generating}
            >
              <Sparkles size={14} /> {generating ? "Generating…" : "Generate"}
            </button>
            <span className="field-hint">
              Drafts the spec below from connected tools and agents. Review it before saving.
            </span>
          </div>
        )}

        <div className="graph-editor-split">
          <div className="field graph-editor-preview">
            <span className="field-label">Preview</span>
            <div className="graph-preview">
              {layout ? (
                <GraphCanvas layout={layout} />
              ) : (
                <p className="graph-editor-empty">Generate a draft or write a spec to see its steps.</p>
              )}
            </div>
          </div>

          <div className="graph-editor-spec-col">
            <label className="field">
              <span className="field-label">Spec (JSON)</span>
              <textarea
                className="field-input resource-systemprompt graph-editor-spec"
                rows={18}
                spellCheck={false}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={PLACEHOLDER}
              />
            </label>
            {check.errors.length > 0 && (
              <ul className="graph-editor-errors" aria-label="Spec problems">
                {check.errors.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {error && <div className="schedule-editor-error">{error}</div>}
      </div>

      <footer className="resource-editor-actions">
        {!isNew && onDelete && (
          <button
            type="button"
            className="btn-secondary resource-editor-delete"
            onClick={onDelete}
            disabled={saving}
          >
            <Trash2 size={14} /> Delete
          </button>
        )}
        <span className="resource-editor-actions-spacer" />
        <button type="button" className="btn-secondary" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <button type="button" className="btn-primary" onClick={() => void handleSave()} disabled={!canSave}>
          {saving ? "Saving…" : isNew ? "Create" : "Save"}
        </button>
      </footer>
    </div>
  );
}
