import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { L } from "../lexicon.js";
import type { RecipientOption } from "../lib/thread-agent.js";
import { Avatar } from "./Avatar.js";

const DEFAULT_RECIPIENT_VALUE = "__default__";

/** The To: line of a conversation: a shadcn Select docked in the composer before the first message, fixed after. */
export function RecipientField({
  name,
  avatar,
  options,
  value,
  onChange,
}: {
  name: string;
  avatar?: string;
  options?: readonly RecipientOption[];
  value?: string;
  onChange?: (agentId: string | undefined) => void;
}) {
  const selectedName =
    options?.find((option) => (option.id ?? "") === (value ?? ""))?.name ?? name;

  return (
    <div className="recipient-field">
      <span className="recipient-label">{L.recipientLabel}:</span>
      {options && onChange ? (
        <Select
          value={value ?? DEFAULT_RECIPIENT_VALUE}
          onValueChange={(next) =>
            onChange(next === DEFAULT_RECIPIENT_VALUE ? undefined : next)
          }
        >
          <SelectTrigger
            size="sm"
            aria-label={L.recipientPickerLabel}
            className="h-7 gap-1.5 rounded-full border-border/70 bg-secondary/70 px-2.5 text-xs font-medium text-foreground shadow-none hover:bg-secondary focus-visible:ring-2"
          >
            <Avatar
              label={selectedName}
              {...(avatar ? { avatar } : {})}
              size={16}
            />
            <SelectValue>{selectedName}</SelectValue>
          </SelectTrigger>
          <SelectContent align="start" position="popper">
            {options.map((option) => (
              <SelectItem
                key={option.id ?? DEFAULT_RECIPIENT_VALUE}
                value={option.id ?? DEFAULT_RECIPIENT_VALUE}
                disabled={option.disabledReason !== undefined}
                title={option.disabledReason}
              >
                <span className="truncate">
                  {option.disabledReason
                    ? `${option.name} (${option.disabledReason})`
                    : option.name}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <span className="recipient-name">
          <Avatar label={name} {...(avatar ? { avatar } : {})} size={16} />
          <span>{name}</span>
        </span>
      )}
    </div>
  );
}
