import type { ReactNode } from "react";
import type { SkillBundle, SkillCatalogEntryInfo } from "@/api-client";
import { AlertTriangle, Bot, BookOpen, FileText, ScrollText, Unlink } from "lucide-react";
import { ProvenanceBadge } from "../ProvenanceBadge.js";
import { CapabilityStatusDot, type CapabilityVisualState } from "../CapabilityControls.js";
import { EditAction, PluginLink, ResourceSection, ResourceView } from "../ResourceView.js";
import { SkeletonLines } from "../ResourceDetailSkeleton.js";
import { useAgentName } from "../agent-names.js";
import type { NewAgentSeed } from "../agents/AgentEditor.js";
import { ASK_FIRST } from "../tools/ToolGrantsField.js";

type IgnoredToolGrants = NonNullable<SkillCatalogEntryInfo["ignoredToolGrants"]>;

const grantRefs = (grants: IgnoredToolGrants) => [...new Set([...grants.tools, ...grants.interruptOn])];

/** An agent that mounts the skill and declares its inert grants; ask-first refs are declared so the editor can show their rule. */
export function agentSeedFromSkill(skill: SkillCatalogEntryInfo, grants: IgnoredToolGrants): NewAgentSeed {
  return {
    name: skill.name,
    description: skill.description,
    declaredTools: grantRefs(grants),
    interruptOn: Object.fromEntries(grants.interruptOn.map((ref) => [ref, ASK_FIRST])),
    skills: [skill.id],
  };
}

export function SkillView({
  skill,
  bundle,
  visualState,
  statusLabel,
  enablement,
  onEdit,
  onUnlink,
  onOpenPlugin,
  onCreateAgent,
}: {
  skill: SkillCatalogEntryInfo;
  bundle: SkillBundle | null | undefined;
  visualState: CapabilityVisualState;
  statusLabel: string;
  enablement?: ReactNode;
  onEdit: () => void;
  onUnlink?: () => void;
  onOpenPlugin?: (pluginName: string) => void;
  onCreateAgent?: (seed: NewAgentSeed) => void;
}) {
  const shipped = skill.source !== "user";
  const shippedFrom = skill.overrides ?? (shipped ? skill.source : undefined);
  const provenance =
    skill.pluginName && shippedFrom === "plugin" ? (
      <PluginLink
        prefix={skill.overrides ? "customized from plugin" : "from plugin"}
        pluginName={skill.pluginName}
        onOpenPlugin={onOpenPlugin}
      />
    ) : shippedFrom === "builtin" ? (
      <span>{skill.overrides ? "Customized from the built-in version" : "Built in to Pizza Bot"}</span>
    ) : undefined;
  const linkedNote = skill.linked ? (
    <span>Linked from {skill.linkTarget ?? "another folder"}; edit it at the source</span>
  ) : undefined;
  const agentName = useAgentName();

  return (
    <ResourceView
      glyph={<BookOpen size={28} strokeWidth={1.5} />}
      name={skill.name}
      badge={<ProvenanceBadge provenance={skill.source} overrides={skill.overrides} />}
      status={
        <>
          <CapabilityStatusDot state={visualState} label={statusLabel} /> {statusLabel}
        </>
      }
      provenance={linkedNote ?? provenance}
      headerAction={
        !skill.linked ? (
          <EditAction label={shipped ? "Customize" : "Edit"} onEdit={onEdit} />
        ) : onUnlink ? (
          <button type="button" className="btn-secondary" onClick={onUnlink}>
            <Unlink size={14} /> Unlink
          </button>
        ) : undefined
      }
    >
      <p className="resource-card-lede">{skill.description}</p>
      {skill.ignoredToolGrants && (
        <IgnoredToolGrantsNotice skill={skill} grants={skill.ignoredToolGrants} onCreateAgent={onCreateAgent} />
      )}
      {enablement}
      <ResourceSection title="Instructions" icon={<ScrollText size={14} />}>
        {bundle === undefined ? (
          <div className="skill-card-body pending">
            <SkeletonLines count={6} />
          </div>
        ) : (
          <pre className="skill-card-body">{bundle?.body.trim() || "(no instructions)"}</pre>
        )}
      </ResourceSection>
      <ResourceSection title="Used by" icon={<Bot size={14} />}>
        {skill.usedBy?.length ? (
          <ul className="resource-chip-list">
            {skill.usedBy.map((id) => (
              <li key={id}>
                <span className="resource-tool-chip">{agentName(id)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="resource-card-empty">No agent mounts this skill, so Pizza Bot reads it directly.</p>
        )}
      </ResourceSection>
      {bundle && bundle.files.length > 0 && (
        <ResourceSection title="Files" icon={<FileText size={14} />}>
          <ul className="skill-card-files">
            {bundle.files.map((file) => (
              <li key={file.path} className="skill-card-file">
                <FileText size={13} /> <code>{file.path}</code>
              </li>
            ))}
          </ul>
        </ResourceSection>
      )}
    </ResourceView>
  );
}

function DeclaredKeys({ keys }: { keys: string[] }) {
  return keys.map((key, i) => (
    <span key={key}>
      {i > 0 && (i === keys.length - 1 ? " and " : ", ")}
      <code>{key}</code>
    </span>
  ));
}

export function IgnoredToolGrantsNotice({
  skill,
  grants,
  onCreateAgent,
}: {
  skill: SkillCatalogEntryInfo;
  grants: IgnoredToolGrants;
  onCreateAgent?: ((seed: NewAgentSeed) => void) | undefined;
}) {
  const refs = grantRefs(grants);
  const where = skill.linked ? `the source SKILL.md${skill.linkTarget ? ` in ${skill.linkTarget}` : ""}` : "its SKILL.md";
  return (
    <div className="mcp-load-error skill-grant-notice" role="note">
      <AlertTriangle size={16} />
      <div className="mcp-load-error-copy">
        {refs.length > 0 ? (
          <p>
            <strong>These tool grants are ignored.</strong> This skill still declares{" "}
            <DeclaredKeys keys={grants.keys} />, but skills no longer grant tools; agents do.
            Add them to an agent that mounts “{skill.name}”, then remove them from {where}.
          </p>
        ) : (
          <p>
            <strong>Unused tool settings.</strong> This skill still declares{" "}
            <DeclaredKeys keys={grants.keys} />, which grants nothing. Skills no longer grant tools;
            you can remove {grants.keys.length > 1 ? "these keys" : "this key"} from {where}.
          </p>
        )}
        {refs.length > 0 && (
          <ul className="resource-chip-list">
            {refs.map((ref) => (
              <li key={ref}>
                <span className="resource-tool-chip">
                  <code>{ref}</code>
                  {grants.interruptOn.includes(ref) && <span className="skill-grant-asks">asks first</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
        {refs.length > 0 && onCreateAgent && (
          <button
            type="button"
            className="btn-secondary skill-grant-create"
            onClick={() => onCreateAgent(agentSeedFromSkill(skill, grants))}
          >
            <Bot size={14} /> Create agent with these grants
          </button>
        )}
      </div>
    </div>
  );
}
