import { useEffect, useRef, useState } from "react";
import { Brain } from "lucide-react";
import type { AgentMemory } from "@/api-client";
import { ResourceSection } from "../ResourceView.js";

export interface AgentNotesSource {
  load: () => Promise<AgentMemory>;
  save: (content: string) => Promise<AgentMemory>;
}

/** The agent's own notes file: what it has learned about the user and its work, editable by the user. */
export function AgentNotes({ agentId, source }: { agentId: string; source: AgentNotesSource }) {
  const [saved, setSaved] = useState<AgentMemory | undefined>();
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<"loading" | "idle" | "saving" | "failed">("loading");
  const activeRef = useRef({ current: false });

  useEffect(() => {
    const active = { current: true };
    activeRef.current = active;
    setSaved(undefined);
    setDraft("");
    setState("loading");
    source
      .load()
      .then((memory) => {
        if (!active.current) return;
        setSaved(memory);
        setDraft(memory.content);
        setState("idle");
      })
      .catch(() => {
        if (!active.current) return;
        setState("failed");
      });
    return () => {
      active.current = false;
    };
    // The source closes over the agent, so the id is what identifies a different agent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  const dirty = saved !== undefined && draft !== saved.content;
  const save = async () => {
    const active = activeRef.current;
    setState("saving");
    try {
      const memory = await source.save(draft);
      if (!active.current) return;
      setSaved(memory);
      setDraft(memory.content);
      setState("idle");
    } catch {
      if (!active.current) return;
      setState("failed");
    }
  };

  return (
    <ResourceSection title="Notes" icon={<Brain size={14} />}>
      <p className="resource-card-empty">
        What this agent remembers about you and its work. It reads these at the start of every conversation and todo, and
        updates them as it learns.
      </p>
      {saved && !saved.enabled && (
        <p className="agent-notes-warning">Memory is off in Settings, so the agent can&apos;t read or update its notes.</p>
      )}
      {saved && !saved.available ? (
        <p className="resource-card-empty">Notes need a data directory and aren&apos;t available here.</p>
      ) : (
        <>
          <textarea
            className="agent-notes-editor"
            aria-label="Agent notes"
            rows={10}
            value={draft}
            disabled={state === "loading" || state === "saving"}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="agent-notes-actions">
            <button type="button" className="btn-primary" disabled={!dirty || state === "saving"} onClick={() => void save()}>
              {state === "saving" ? "Saving…" : "Save notes"}
            </button>
            {dirty && (
              <button type="button" className="btn-secondary" disabled={state === "saving"} onClick={() => setDraft(saved?.content ?? "")}>
                Discard
              </button>
            )}
            {state === "failed" && <span className="agent-notes-warning">Couldn&apos;t reach the notes. Try again.</span>}
          </div>
        </>
      )}
    </ResourceSection>
  );
}
