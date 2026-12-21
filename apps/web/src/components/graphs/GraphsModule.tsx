import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Copy, History, Network, Waypoints } from "lucide-react";
import type { GraphSpec, ListedGraph } from "@pizza-bot/core";
import { graphLayout } from "@/projection";
import { errorMessage, type ApiClient, type GraphDraft, type GraphListing, type ThreadInfo } from "@/api-client";
import { ResourceModule } from "../ResourceModule.js";
import { ResourceList } from "../ResourceList.js";
import { EditAction, PluginLink, ResourceSection, ResourceView } from "../ResourceView.js";
import { ProvenanceBadge } from "../ProvenanceBadge.js";
import { useAppToast } from "../AppToast.js";
import { L } from "../../lexicon.js";
import { GraphCanvas } from "./GraphCanvas.js";
import { GraphEditor } from "./GraphEditor.js";
import { graphSpecOf, saveDuplicate } from "./graph-editor.js";

const RUNS_POLL_MS = 5_000;

const matches = (g: ListedGraph, q: string) =>
  g.name.toLowerCase().includes(q) ||
  g.id.toLowerCase().includes(q) ||
  (g.description ?? "").toLowerCase().includes(q);

export function GraphsModule({
  client,
  listing,
  focusId,
  onOpenRun,
  onSave,
  onCreate,
  onDelete,
  onGenerate,
  onOpenPlugin,
}: {
  client: ApiClient;
  listing: GraphListing;
  focusId?: string;
  onOpenRun: (run: ThreadInfo) => void;
  onSave: (spec: GraphSpec) => Promise<unknown>;
  /** Refuses an id a graph already holds, rather than replacing it. */
  onCreate: (spec: GraphSpec) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onGenerate: (prompt: string) => Promise<GraphDraft>;
  onOpenPlugin?: (pluginName: string) => void;
}) {
  const notify = useAppToast();
  const graphs = listing.graphs;
  // An unparseable file still owns its id, so a new graph must not overwrite it.
  const takenIds = useMemo(
    () => new Set([...graphs.map((g) => g.id), ...listing.invalid.map((f) => f.file.replace(/\.json$/, ""))]),
    [graphs, listing.invalid],
  );
  return (
    <ResourceModule
      items={graphs}
      getId={(g) => g.id}
      {...(focusId ? { focusId } : {})}
      icon={<Network size={18} />}
      emptyIcon={<Network size={40} strokeWidth={1} />}
      title={L.graphsSection}
      newLabel="New graph"
      emptyText="Select a graph to see its steps and runs."
      renderHeaderActions={() =>
        listing.invalid.length > 0 ? (
          <span
            className="graph-invalid-badge"
            title={listing.invalid.map((f) => `${f.file}: ${f.errors.join("; ")}`).join("\n")}
          >
            <AlertTriangle size={14} /> {listing.invalid.length} invalid{" "}
            {listing.invalid.length === 1 ? "file" : "files"}
          </span>
        ) : null
      }
      renderList={({ selectedId, onSelect }) => (
        <ResourceList
          items={graphs}
          getId={(g) => g.id}
          selectedId={selectedId}
          onSelect={onSelect}
          matches={matches}
          label={L.graphsSection}
          searchPlaceholder="Search graphs..."
          emptyTitle="No graphs yet"
          emptySub={
            <>
              Create one with <strong>New graph</strong>, then choose it as what a schedule or
              webhook runs under Routines.
            </>
          }
          noMatchSub={(q) => `No graphs match “${q}”`}
          renderRow={(g) => (
            <span className="resource-row-main">
              <span className="resource-row-line1">
                <span className="resource-row-name">{g.name}</span>
                <span className="resource-row-badges">
                  {g.source === "plugin" && <ProvenanceBadge provenance="plugin" />}
                  <span className="graph-step-count">{g.nodes.length} steps</span>
                </span>
              </span>
              {g.description && <span className="resource-row-desc">{g.description}</span>}
            </span>
          )}
        />
      )}
      renderDetail={({ selection, selected, setSelection, confirmAction }) => {
        const save = async (spec: GraphSpec) => {
          await onSave(spec);
          setSelection({ mode: "view", id: spec.id });
        };
        if (selection?.mode === "new") {
          return (
            <GraphEditor
              key="new"
              graph={null}
              takenIds={takenIds}
              onSave={async (spec) => {
                await onCreate(spec);
                setSelection({ mode: "view", id: spec.id });
              }}
              onGenerate={onGenerate}
              onCancel={() => setSelection(null)}
            />
          );
        }
        if (!selected) return null;
        if (selection?.mode === "edit" && selected.source === "user") {
          return (
            <GraphEditor
              key={selected.id}
              graph={graphSpecOf(selected)}
              takenIds={takenIds}
              onSave={save}
              onGenerate={onGenerate}
              onDelete={() =>
                void confirmAction(
                  `Delete “${selected.name}”? Its spec file is removed; existing runs keep the version they started with. A graph that a trigger runs can't be deleted until the trigger is removed.`,
                  async () => {
                    try {
                      await onDelete(selected.id);
                    } catch (e) {
                      // The dialog shows the thrown message; prefer the server's sentence over the request summary.
                      throw new Error(errorMessage(e) ?? "The graph could not be deleted.", { cause: e });
                    }
                  },
                  { title: "Delete graph?", confirmLabel: "Delete", destructive: true, successMessage: "Graph deleted" },
                )
              }
              onCancel={() => setSelection({ mode: "view", id: selected.id })}
            />
          );
        }
        return (
          <GraphDetail
            key={selected.id}
            client={client}
            graph={selected}
            onOpenRun={onOpenRun}
            onEdit={() => setSelection({ mode: "edit", id: selected.id })}
            onDuplicate={async () => {
              let copy: GraphSpec;
              try {
                copy = await saveDuplicate(selected, takenIds, onCreate);
              } catch (e) {
                notify({ title: "Could not duplicate graph", description: errorMessage(e), tone: "error" });
                return;
              }
              notify({ title: "Graph duplicated", description: `Saved as ${copy.id}`, tone: "success" });
              setSelection({ mode: "edit", id: copy.id });
            }}
            {...(onOpenPlugin ? { onOpenPlugin } : {})}
          />
        );
      }}
    />
  );
}

function GraphDetail({
  client,
  graph,
  onOpenRun,
  onEdit,
  onDuplicate,
  onOpenPlugin,
}: {
  client: ApiClient;
  graph: ListedGraph;
  onOpenRun: (run: ThreadInfo) => void;
  onEdit: () => void;
  onDuplicate: () => Promise<void>;
  onOpenPlugin?: (pluginName: string) => void;
}) {
  const [duplicating, setDuplicating] = useState(false);
  const layout = useMemo(() => graphLayout(graph), [graph]);
  const [runs, setRuns] = useState<ThreadInfo[] | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const rows = await client.listGraphRuns(graph.id);
        if (alive) setRuns([...rows].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)));
      } catch {
        if (alive) setRuns((prev) => prev ?? []);
      }
      if (alive) timer = setTimeout(() => void load(), RUNS_POLL_MS);
    };
    void load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [client, graph.id]);

  return (
    <ResourceView
      glyph={<Network size={20} />}
      name={graph.name}
      status={graph.description}
      {...(graph.source === "plugin" ? { badge: <ProvenanceBadge provenance="plugin" /> } : {})}
      provenance={
        graph.source === "plugin" ? (
          <>
            <code>{graph.id}</code> · read-only ·{" "}
            <PluginLink pluginName={graph.pluginName} {...(onOpenPlugin ? { onOpenPlugin } : {})} />
          </>
        ) : (
          <code>{graph.id}</code>
        )
      }
      headerAction={
        graph.source === "plugin" ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={duplicating}
            title="Save an editable copy as your own graph"
            onClick={() => {
              setDuplicating(true);
              void onDuplicate().finally(() => setDuplicating(false));
            }}
          >
            <Copy size={14} /> {duplicating ? "Duplicating…" : "Duplicate"}
          </button>
        ) : (
          <EditAction onEdit={onEdit} />
        )
      }
    >
      <ResourceSection title="Steps" icon={<Waypoints size={14} />}>
        <div className="graph-preview">
          <GraphCanvas layout={layout} />
        </div>
      </ResourceSection>
      <ResourceSection title="Runs" icon={<History size={14} />}>
        {runs === null ? (
          <p className="graph-runs-empty">Loading runs…</p>
        ) : runs.length === 0 ? (
          <p className="graph-runs-empty">No runs yet. Runs start from a schedule, a webhook, or the API.</p>
        ) : (
          <ul className="graph-runs">
            {runs.map((run) => (
              <li key={run.threadId}>
                <button type="button" className="graph-run-row" onClick={() => onOpenRun(run)}>
                  <span className="graph-run-row-when">{formatWhen(run.createdAt)}</span>
                  <span className="graph-run-row-source">{run.source === "trigger" ? "Trigger" : "Manual"}</span>
                  {run.awaitingAction && <span className="graph-run-row-await">Waiting for you</span>}
                  <span className="graph-run-row-id">{run.threadId}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </ResourceSection>
    </ResourceView>
  );
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}
