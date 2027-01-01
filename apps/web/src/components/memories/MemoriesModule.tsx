import { useEffect, useState } from "react";
import { errorMessage } from "@/api-client";
import type { MemoryInfo, MemoryDoc } from "@/api-client";
import { Brain, FileText, Trash2 } from "lucide-react";
import { ResourceModule, type ResourceDetailArgs } from "../ResourceModule.js";
import { DetailHeader } from "../DetailHeader.js";
import { EditAction, ResourceSection, ResourceView } from "../ResourceView.js";
import { SkeletonLines } from "../ResourceDetailSkeleton.js";
import { useKeyedDoc } from "../../use-keyed-doc.js";
import { relativeTime } from "../../lib/conversation.js";
import { ResourceList } from "../ResourceList.js";
import { L } from "../../lexicon.js";
import { slugify } from "../../lib/utils.js";
import { useAppToast } from "../AppToast.js";

export interface MemoriesModuleProps {
  memories: MemoryInfo[];
  onCreate: (id: string, content: string) => Promise<MemoryDoc>;
  onUpdate: (id: string, content: string) => Promise<MemoryDoc>;
  onDelete: (id: string) => Promise<boolean>;
  onGetContent: (id: string) => Promise<MemoryDoc | undefined>;
}

const matches = (m: MemoryInfo, q: string) =>
  m.id.toLowerCase().includes(q) || m.preview.toLowerCase().includes(q);

export function MemoriesModule({ memories, onCreate, onUpdate, onDelete, onGetContent }: MemoriesModuleProps) {
  return (
    <ResourceModule
      items={memories}
      getId={(m) => m.id}
      icon={<Brain size={18} />}
      emptyIcon={<Brain size={40} strokeWidth={1} />}
      title={L.memoriesSection}
      newLabel={`New ${L.memory.toLowerCase()}`}
      emptyText={`Select a ${L.memory.toLowerCase()} to see it, or create a new one.`}
      renderList={({ selectedId, onSelect }) => (
        <ResourceList
          items={memories}
          getId={(m) => m.id}
          selectedId={selectedId}
          onSelect={onSelect}
          matches={matches}
          label={L.memories}
          searchPlaceholder={`Search ${L.memories.toLowerCase()}...`}
          emptyTitle={L.noMemories}
          emptySub="Memories the assistant saves will appear here."
          noMatchSub={(q) => `No ${L.memories.toLowerCase()} match “${q}”`}
          renderRow={(m) => (
            <span className="resource-row-main">
              <span className="resource-row-line1">
                <span className="resource-row-name">{m.id}</span>
              </span>
              <span className="resource-row-desc">{m.preview || "(empty)"}</span>
            </span>
          )}
        />
      )}
      renderDetail={(args) => (
        <MemoryDetail
          {...args}
          existingIds={memories.map((m) => m.id)}
          onCreate={onCreate}
          onUpdate={onUpdate}
          onDelete={onDelete}
          onGetContent={onGetContent}
        />
      )}
    />
  );
}

function MemoryDetail({
  selection,
  selected,
  setSelection,
  confirmAction,
  existingIds,
  onCreate,
  onUpdate,
  onDelete,
  onGetContent,
}: ResourceDetailArgs<MemoryInfo> &
  Omit<MemoriesModuleProps, "memories"> & { existingIds: string[] }) {
  const content = useKeyedDoc(
    selection?.mode === "view" && selected ? selected.id : null,
    onGetContent,
    selected?.updatedAt,
  );
  const handleCreate = async (id: string, body: string) => {
    const created = await onCreate(id, body);
    setSelection({ mode: "view", id: created.id });
  };
  const handleUpdate = async (id: string, body: string) => {
    const updated = await onUpdate(id, body);
    setSelection({ mode: "view", id });
    return updated;
  };

  if (selection?.mode === "new") {
    return (
      <MemoryEditor
        key="new"
        id={null}
        existingIds={existingIds}
        onCreate={handleCreate}
        onUpdate={handleUpdate}
        onCancel={() => setSelection(null)}
        onGetContent={onGetContent}
      />
    );
  }
  if (!selected) return null;
  const id = selected.id;
  if (selection?.mode === "edit") {
    return (
      <MemoryEditor
        key={id}
        id={id}
        existingIds={existingIds}
        onCreate={handleCreate}
        onUpdate={handleUpdate}
        onDelete={() =>
          void confirmAction(
            `Delete this ${L.memory.toLowerCase()}? This can’t be undone.`,
            () => onDelete(id),
            {
              title: `Delete ${L.memory.toLowerCase()}?`,
              confirmLabel: "Delete",
              destructive: true,
            },
          )
        }
        onCancel={() => setSelection({ mode: "view", id })}
        onGetContent={onGetContent}
      />
    );
  }
  return (
    <ResourceView
      glyph={<Brain size={28} strokeWidth={1.5} />}
      name={id}
      status={`Updated ${relativeTime(selected.updatedAt)} · ${selected.size.toLocaleString()} bytes`}
      provenance={<code>memories/{id}.md</code>}
      headerAction={<EditAction onEdit={() => setSelection({ mode: "edit", id })} />}
    >
      <p className="resource-card-lede">The assistant reads this across every conversation.</p>
      <ResourceSection title="Content" icon={<FileText size={14} />}>
        {content === undefined ? (
          <div className="skill-card-body pending">
            <SkeletonLines count={6} />
          </div>
        ) : (
          <pre className="skill-card-body">{content?.content.trim() || "(empty)"}</pre>
        )}
      </ResourceSection>
    </ResourceView>
  );
}

function MemoryEditor({
  id,
  existingIds,
  onCreate,
  onUpdate,
  onDelete,
  onCancel,
  onGetContent,
}: {
  id: string | null;
  existingIds: string[];
  onCreate: (id: string, content: string) => Promise<void>;
  onUpdate: (id: string, content: string) => Promise<MemoryDoc>;
  onDelete?: () => void;
  onCancel: () => void;
  onGetContent: (id: string) => Promise<MemoryDoc | undefined>;
}) {
  const notify = useAppToast();
  const isNew = id === null;
  const [name, setName] = useState(id ?? "");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  // Ignore content that resolves after this keyed editor switches or unmounts.
  useEffect(() => {
    if (isNew) return;
    let alive = true;
    setLoading(true);
    setLoadError(null);
    onGetContent(id).then(
      (doc) => {
        if (!alive) return;
        setContent(doc?.content ?? "");
        setLoading(false);
      },
      (e: unknown) => {
        if (!alive) return;
        setLoadError(errorMessage(e) ?? "Could not load this memory.");
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [id, isNew, onGetContent, loadAttempt]);

  const slug = slugify(name, "memory");
  const idCollision = isNew && slug !== "" && existingIds.includes(slug);
  // Saving after a failed load would overwrite the memory with an empty draft.
  const canSave = name.trim() !== "" && !idCollision && !saving && !loading && loadError === null;

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      if (isNew) await onCreate(slug, content);
      else await onUpdate(id, content);
      notify({ title: isNew ? "Memory created" : "Memory saved", tone: "success" });
    } catch (e) {
      setError(errorMessage(e) ?? "Save failed");
      notify({
        title: "Could not save memory",
        description: errorMessage(e),
        tone: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="resource-editor">
      <DetailHeader
        inline
        backLabel={L.memoriesSection}
        onBack={onCancel}
      />
      <header className="resource-editor-head">
        <h2 className="resource-editor-title">{isNew ? `New ${L.memory.toLowerCase()}` : `Edit ${id}`}</h2>
      </header>

      <div className="resource-editor-body">
        <label className="field">
          <span className="field-label">Name</span>
          <input
            className="field-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. user-preferences"
            disabled={!isNew}
          />
          {isNew && name.trim() !== "" && (
            <span className="field-hint">
              Saved as <code>memories/{slug}.md</code>
            </span>
          )}
          {idCollision && <span className="field-hint error">A memory named “{slug}” already exists.</span>}
        </label>

        <label className="field">
          <span className="field-label">Content</span>
          <p className="field-hint">Markdown. The assistant reads this across every conversation.</p>
          <textarea
            className="field-input resource-systemprompt"
            rows={18}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder={loading ? "Loading…" : "# Notes\n\n- …"}
            disabled={loading || loadError !== null}
          />
        </label>

        {loadError && (
          <div className="schedule-editor-error" role="alert">
            {loadError}{" "}
            <button type="button" className="btn-secondary" onClick={() => setLoadAttempt((n) => n + 1)}>
              Retry
            </button>
          </div>
        )}

        {error && <div className="schedule-editor-error">{error}</div>}
      </div>

      <footer className="resource-editor-actions">
        {!isNew && onDelete && (
          <button type="button" className="btn-secondary resource-editor-delete" onClick={onDelete} disabled={saving}>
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
