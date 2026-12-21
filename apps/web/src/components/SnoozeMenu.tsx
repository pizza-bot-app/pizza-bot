import { Clock } from "lucide-react";
import { snoozePresets } from "../lib/todo-ownership.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";

export interface SnoozeMenuProps {
  onSnooze: (until: string) => void;
  /** Header placement shows a text label; list rows show the icon alone. */
  labeled?: boolean;
}

export function SnoozeMenu({ onSnooze, labeled = false }: SnoozeMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={labeled ? "snooze-trigger" : "thread-action"}
          aria-label="Snooze"
          title="Snooze"
          onClick={(event) => event.stopPropagation()}
        >
          <Clock size={14} />
          {labeled && <span>Snooze</span>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
        <DropdownMenuLabel>Snooze until</DropdownMenuLabel>
        {snoozePresets().map((preset) => (
          <DropdownMenuItem key={preset.label} onSelect={() => onSnooze(preset.until)}>
            {preset.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
