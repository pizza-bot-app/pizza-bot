import { Forward } from "lucide-react";
import { MessageAction } from "@/components/ai-elements/message";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { L } from "../lexicon.js";
import type { RecipientOption } from "../lib/thread-agent.js";

export interface ForwardActionProps {
  /** Who the copy can go to; with fewer than two there is nothing to choose, so a click forwards. */
  options: readonly RecipientOption[];
  /** The conversation's own agent; absent for Pizza Bot. */
  currentAgentId?: string;
  /** Called without an option to keep the conversation's own agent. */
  onForward: (option?: RecipientOption) => void;
}

export function ForwardAction({ options, currentAgentId, onForward }: ForwardActionProps) {
  const button = (
    <MessageAction
      className="fork-btn"
      size="icon-xs"
      variant="ghost"
      tooltip={L.forwardConversation}
      label={L.forwardConversation}
      {...(options.length < 2 ? { onClick: () => onForward() } : {})}
    >
      <Forward className="size-3.5" />
    </MessageAction>
  );
  if (options.length < 2) return button;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto max-w-72">
        <DropdownMenuLabel>{L.forwardTo}</DropdownMenuLabel>
        {options.map((option) => {
          const current = option.id === currentAgentId;
          return (
            <DropdownMenuCheckboxItem
              key={option.id ?? ""}
              checked={current}
              disabled={option.disabledReason !== undefined}
              onSelect={() => onForward(current ? undefined : option)}
            >
              <span className="truncate">
                {option.disabledReason ? `${option.name} (${option.disabledReason})` : option.name}
              </span>
            </DropdownMenuCheckboxItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
