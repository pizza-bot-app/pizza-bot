import { Check, Clock, Folder, FolderOpen, MoreHorizontal, Pin, PinOff, Trash2 } from "lucide-react";
import type { FolderInfo, ThreadInfo } from "@/api-client";
import { snoozePresets } from "../lib/todo-ownership.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";

/** The touch counterpart of a row's hover actions: one tap target, one flat menu (no nested submenus). */
export function ThreadRowMenu({
  thread,
  folders,
  canSnooze,
  onSnooze,
  onMove,
  onPinToggle,
  onDelete,
  onMenuOpenChange,
}: {
  thread: ThreadInfo;
  folders: FolderInfo[];
  canSnooze: boolean;
  onSnooze: (until: string) => void;
  onMove: (folderId: string | null) => void;
  onPinToggle: () => void;
  onDelete: () => void;
  onMenuOpenChange: (open: boolean) => void;
}) {
  return (
    <DropdownMenu onOpenChange={onMenuOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="thread-menu-trigger"
          aria-label={`Actions for ${thread.title}`}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreHorizontal size={18} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        className="thread-row-menu"
        onClick={(event) => event.stopPropagation()}
      >
        <DropdownMenuItem onSelect={onPinToggle}>
          {thread.pinned ? <PinOff /> : <Pin />}
          {thread.pinned ? "Unpin" : "Pin"}
        </DropdownMenuItem>
        {canSnooze && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Snooze until</DropdownMenuLabel>
            {snoozePresets().map((preset) => (
              <DropdownMenuItem key={preset.label} onSelect={() => onSnooze(preset.until)}>
                <Clock />
                {preset.label}
              </DropdownMenuItem>
            ))}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Move to</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => onMove(null)}>
          {!thread.folderId ? <Check /> : <FolderOpen />}
          Unfiled
        </DropdownMenuItem>
        {folders.map((folder) => (
          <DropdownMenuItem key={folder.folderId} onSelect={() => onMove(folder.folderId)}>
            {thread.folderId === folder.folderId ? <Check /> : <Folder />}
            {folder.name}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={onDelete}>
          <Trash2 />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
