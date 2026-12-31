import { useEffect, useState, useSyncExternalStore } from "react";
import type { MermaidOptions, PluginConfig } from "streamdown";

let cache: PluginConfig | undefined;
let inFlight: Promise<PluginConfig | undefined> | undefined;

/**
 * Loads optional renderers once without putting their large dependency graphs on
 * the initial page path. A failed chunk leaves Streamdown's basic Markdown
 * renderer usable, and a later mount can retry the load.
 */
export function loadStreamdownPlugins(): Promise<PluginConfig | undefined> {
  if (cache) return Promise.resolve(cache);
  if (inFlight) return inFlight;

  inFlight = Promise.all([
    import("@streamdown/cjk"),
    import("@streamdown/code"),
    import("@streamdown/math"),
    import("@streamdown/mermaid"),
    // Hides the MathML copy KaTeX emits for screen readers; without it math shows twice.
    import("katex/dist/katex.min.css"),
  ])
    .then(([cjk, code, math, mermaid]) => {
      cache = {
        cjk: cjk.cjk,
        code: code.code,
        math: math.math,
        mermaid: mermaid.mermaid,
      };
      return cache;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[web] enhanced Markdown renderers failed to load; using basic rendering: ${message}`,
      );
      return undefined;
    })
    .finally(() => {
      inFlight = undefined;
    });

  return inFlight;
}

export function useStreamdownPlugins(): PluginConfig | undefined {
  const [plugins, setPlugins] = useState<PluginConfig | undefined>(() => cache);

  useEffect(() => {
    if (cache) return;

    let active = true;
    void loadStreamdownPlugins().then((loaded) => {
      if (active && loaded) setPlugins(loaded);
    });
    return () => {
      active = false;
    };
  }, []);

  return plugins;
}

type DiagramTheme = "default" | "dark";

export const MERMAID_OPTIONS: Record<DiagramTheme, MermaidOptions> = {
  default: { config: { theme: "default" } },
  dark: { config: { theme: "dark" } },
};

function subscribeToThemeClass(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["class"] });
  return () => observer.disconnect();
}

/** Streamdown ignores a changed Mermaid config, so also pass this as its `key` to redraw diagrams. */
export function useDiagramTheme(): DiagramTheme {
  return useSyncExternalStore(
    subscribeToThemeClass,
    () => (document.documentElement.classList.contains("light") ? "default" : "dark"),
    () => "dark",
  );
}
