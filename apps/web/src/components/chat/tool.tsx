// Derived from Vercel AI Elements, built on the shadcn Trace and Code Block, and modified for Pizza Bot OSS.
"use client";

import { Badge } from "@/components/ui/badge";
import { CodeBlock, CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import { cn, formatArgumentLabel } from "@/lib/utils";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import {
  CheckCircleIcon,
  CircleIcon,
  ClockIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { isValidElement } from "react";

export type ToolProps = ComponentProps<typeof TraceCollapsible>;

export const Tool = ({ className, ...props }: ToolProps) => (
  <Trace className="not-prose">
    <TraceCollapsible className={className} {...props} />
  </Trace>
);

export type ToolPart = ToolUIPart | DynamicToolUIPart;

export type ToolHeaderProps = {
  title?: string;
  className?: string;
  avatar?: ReactNode;
} & (
  | { type: ToolUIPart["type"]; state: ToolUIPart["state"]; toolName?: never }
  | {
      type: DynamicToolUIPart["type"];
      state: DynamicToolUIPart["state"];
      toolName: string;
    }
);

// Persisted checkpoints may still contain approval-responded; active runs resolve
// to the normal completed, denied, or error terminal states.
const statusLabels: Record<ToolPart["state"], string> = {
  "input-streaming": "Pending",
  "input-available": "Running",
  "approval-requested": "Awaiting approval",
  "approval-responded": "Completed",
  "output-available": "Completed",
  "output-denied": "Denied",
  "output-error": "Error",
};

const traceStatus: Record<ToolPart["state"], "running" | "error" | "pending" | undefined> = {
  "input-streaming": "running",
  "input-available": "running",
  "approval-requested": "pending",
  "approval-responded": undefined,
  "output-available": undefined,
  "output-denied": undefined,
  "output-error": "error",
};

const statusIcons: Record<ToolPart["state"], ReactNode> = {
  "approval-requested": <ClockIcon className="size-4 text-warning" />,
  "approval-responded": <CheckCircleIcon className="size-4 text-info" />,
  "input-available": <ClockIcon className="size-4 animate-pulse" />,
  "input-streaming": <CircleIcon className="size-4" />,
  "output-available": <CheckCircleIcon className="size-4 text-success" />,
  "output-denied": <XCircleIcon className="size-4 text-warning" />,
  "output-error": <XCircleIcon className="size-4 text-destructive" />,
};

export const getStatusBadge = (status: ToolPart["state"]) => (
  <Badge className="gap-1.5 rounded-full text-xs" variant="secondary">
    {statusIcons[status]}
    {statusLabels[status]}
  </Badge>
);

function formatToolDisplayName(rawName: string): string {
  const segments = rawName
    .split("__")
    .map((part) => part.trim())
    .filter(Boolean);
  const effective =
    segments.length >= 3 && segments[0]!.toLowerCase() === "mcp"
      ? segments.slice(1)
      : segments;
  if (effective.length >= 2) {
    const server = formatArgumentLabel(effective[0]!);
    const action = formatArgumentLabel(effective.slice(1).join(" "));
    return `${server} · ${action}`;
  }
  return formatArgumentLabel(rawName);
}

export const ToolHeader = ({
  className,
  title,
  type,
  state,
  toolName,
  avatar,
  ...props
}: ToolHeaderProps) => {
  const derivedName =
    type === "dynamic-tool" ? toolName : type.split("-").slice(1).join("-");
  const displayName = title ?? formatToolDisplayName(derivedName);

  return (
    <TraceCollapsibleTrigger className={className} {...props}>
      <TraceLine status={traceStatus[state]}>
        <TraceIcon>{avatar ?? <WrenchIcon />}</TraceIcon>
        <TraceTitle title={derivedName}>{displayName}</TraceTitle>
        <TraceDescription>{statusLabels[state]}</TraceDescription>
      </TraceLine>
    </TraceCollapsibleTrigger>
  );
};

export type ToolContentProps = ComponentProps<typeof TraceCollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <TraceCollapsibleContent className={cn("space-y-3", className)} {...props} />
);

function prettyJson(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null ? JSON.stringify(parsed, null, 2) : undefined;
  } catch {
    return undefined;
  }
}

const HighlightedJson = ({ value }: { value: string }) => {
  const lines = useHighlightedCode(value, "json");
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap>
        {lines.map((line, i) => (
          <CodeBlockLine key={i}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
};

const ToolCodeBlock = ({ value, error }: { value: string; error?: boolean }) => {
  const json = error ? undefined : prettyJson(value);
  if (json !== undefined) return <HighlightedJson value={json} />;
  return (
    <CodeBlock size="sm" variant={error ? "destructive" : "default"}>
      <CodeBlockContent wrap>{value}</CodeBlockContent>
    </CodeBlock>
  );
};

export type ToolInputProps = ComponentProps<"div"> & {
  input: ToolPart["input"];
};

export const ToolInput = ({ className, input, ...props }: ToolInputProps) => (
  <div className={cn("space-y-2 overflow-hidden", className)} {...props}>
    <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
      Parameters
    </h4>
    <ToolCodeBlock value={JSON.stringify(input, null, 2)} />
  </div>
);

export type ToolOutputProps = ComponentProps<"div"> & {
  output: ToolPart["output"];
  errorText: ToolPart["errorText"];
};

export const ToolOutput = ({
  className,
  output,
  errorText,
  ...props
}: ToolOutputProps) => {
  const hasOutput = output !== undefined && output !== null;
  if (!hasOutput && !errorText) {
    return null;
  }

  let Output: ReactNode = <div>{hasOutput ? String(output) : ""}</div>;

  if (typeof output === "object" && !isValidElement(output)) {
    Output = <ToolCodeBlock value={JSON.stringify(output, null, 2)} />;
  } else if (typeof output === "string") {
    Output = <ToolCodeBlock value={output} />;
  } else if (isValidElement(output)) {
    Output = <div>{output as ReactNode}</div>;
  }

  return (
    <div className={cn("space-y-2", className)} {...props}>
      <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
        {errorText ? "Error" : "Result"}
      </h4>
      {errorText && <ToolCodeBlock value={errorText} error />}
      {hasOutput && Output}
    </div>
  );
};
