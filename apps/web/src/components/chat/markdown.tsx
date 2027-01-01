import type { ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { MERMAID_OPTIONS, useDiagramTheme, useStreamdownPlugins } from "./streamdown-plugins.js";

export type MarkdownProps = Omit<ComponentProps<typeof Streamdown>, "plugins" | "mermaid">;

/** Streamdown with the app's lazily loaded renderers and theme-aware diagrams. */
export function Markdown(props: MarkdownProps) {
  const plugins = useStreamdownPlugins();
  const diagramTheme = useDiagramTheme();
  return (
    <Streamdown
      // Streamdown ignores a changed Mermaid config, so a theme switch has to remount it.
      key={diagramTheme}
      {...props}
      plugins={plugins}
      mermaid={MERMAID_OPTIONS[diagramTheme]}
    />
  );
}
