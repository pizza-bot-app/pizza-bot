import type { ReactNode } from "react";

export interface ModuleTab<K extends string> {
  key: K;
  label: string;
  icon?: ReactNode;
  count?: number;
}

export interface ModuleTabsProps<K extends string> {
  tabs: readonly ModuleTab<K>[];
  active: K;
  onSelect: (key: K) => void;
  ariaLabel: string;
}

export function ModuleTabs<K extends string>({ tabs, active, onSelect, ariaLabel }: ModuleTabsProps<K>) {
  return (
    <nav className="module-tabs" role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          className={`module-tab${tab.key === active ? " active" : ""}`}
          aria-selected={tab.key === active}
          onClick={() => onSelect(tab.key)}
        >
          {tab.icon}
          <span>{tab.label}</span>
          {tab.count != null && <span className="module-tab-count">{tab.count}</span>}
        </button>
      ))}
    </nav>
  );
}
