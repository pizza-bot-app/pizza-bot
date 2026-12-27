import { Fragment } from "react";
import type { LucideIcon } from "lucide-react";
import {
  BookOpen,
  Bot,
  Brain,
  Cable,
  Inbox,
  ListTodo,
  MoreHorizontal,
  Network,
  Pizza,
  Puzzle,
  ScrollText,
  Settings,
  Zap,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { AppView } from "../admin-visibility.js";
import { L } from "../lexicon.js";

interface AppNavigationProps {
  view: AppView;
  enableMemories: boolean;
  onViewChange: (view: AppView) => void;
}

interface NavDestination {
  view: AppView;
  label: string;
  icon: LucideIcon;
}

const inboxDestination: NavDestination = {
  view: "inbox",
  label: L.inboxSection,
  icon: Inbox,
};

const todosDestination: NavDestination = {
  view: "todos",
  label: L.todosSection,
  icon: ListTodo,
};

const routinesDestination: NavDestination = {
  view: "routines",
  label: L.routinesSection,
  icon: Zap,
};

const graphsDestination: NavDestination = {
  view: "graphs",
  label: L.graphsSection,
  icon: Network,
};

const memoriesDestination: NavDestination = {
  view: "memories",
  label: L.memoriesSection,
  icon: Brain,
};

const agentsDestination: NavDestination = {
  view: "agents",
  label: L.agentsSection,
  icon: Bot,
};

const skillsDestination: NavDestination = {
  view: "skills",
  label: L.skillsSection,
  icon: BookOpen,
};

const mcpDestination: NavDestination = {
  view: "mcp",
  label: L.mcpSection,
  icon: Cable,
};

const pluginsDestination: NavDestination = {
  view: "plugins",
  label: L.pluginsSection,
  icon: Puzzle,
};

const settingsDestination: NavDestination = {
  view: "settings",
  label: L.settingsSection,
  icon: Settings,
};

const logsDestination: NavDestination = {
  view: "logs",
  label: "Logs",
  icon: ScrollText,
};

// Four plus More is the most a 320px-wide bar fits with readable labels.
const MOBILE_BAR_SLOTS = 4;

function RailButton({
  destination,
  view,
  onViewChange,
}: {
  destination: NavDestination;
  view: AppView;
  onViewChange: (view: AppView) => void;
}) {
  const Icon = destination.icon;
  const active = view === destination.view;

  return (
    <button
      type="button"
      className={`iconrail-btn${active ? " active" : ""}`}
      title={destination.label}
      aria-label={destination.label}
      aria-current={active ? "page" : undefined}
      onClick={() => onViewChange(destination.view)}
    >
      <Icon size={20} />
    </button>
  );
}

function MobileNavButton({
  destination,
  view,
  onViewChange,
}: {
  destination: NavDestination;
  view: AppView;
  onViewChange: (view: AppView) => void;
}) {
  const Icon = destination.icon;
  const active = view === destination.view;

  return (
    <button
      type="button"
      className={`mobile-nav-btn${active ? " active" : ""}`}
      aria-label={destination.label}
      aria-current={active ? "page" : undefined}
      onClick={() => onViewChange(destination.view)}
    >
      <Icon size={20} />
      <span>{destination.label}</span>
    </button>
  );
}

/** Desktop and mobile share one order; the mobile bar takes its head and More the rest. */
export function navigationLayout(enableMemories: boolean) {
  const desktopDestinations = [
    inboxDestination,
    todosDestination,
    routinesDestination,
    agentsDestination,
    ...(enableMemories ? [memoriesDestination] : []),
    graphsDestination,
    skillsDestination,
    mcpDestination,
  ];
  const mobileFeatureDestinations = desktopDestinations.slice(MOBILE_BAR_SLOTS);
  const utilityDestinations = [pluginsDestination, logsDestination, settingsDestination];
  return {
    desktopDestinations,
    utilityDestinations,
    mobileDestinations: desktopDestinations.slice(0, MOBILE_BAR_SLOTS),
    mobileFeatureDestinations,
    moreDestinations: [...mobileFeatureDestinations, ...utilityDestinations],
  };
}

export function AppNavigation({
  view,
  enableMemories,
  onViewChange,
}: AppNavigationProps) {
  const {
    desktopDestinations,
    utilityDestinations,
    mobileDestinations,
    mobileFeatureDestinations,
    moreDestinations,
  } = navigationLayout(enableMemories);
  const moreActive = moreDestinations.some((destination) => destination.view === view);

  return (
    <>
      <nav className="iconrail" aria-label="Primary navigation">
        <div className="iconrail-logo" role="img" aria-label="Pizza Bot" title="Pizza Bot">
          <Pizza size={24} strokeWidth={1.8} />
        </div>
        {desktopDestinations.map((destination) => (
          <RailButton
            key={destination.view}
            destination={destination}
            view={view}
            onViewChange={onViewChange}
          />
        ))}
        <div className="iconrail-spacer" />
        {utilityDestinations.map((destination) => (
          <RailButton
            key={destination.view}
            destination={destination}
            view={view}
            onViewChange={onViewChange}
          />
        ))}
      </nav>

      <nav className="mobile-nav" aria-label="Primary navigation">
        {mobileDestinations.map((destination) => (
          <MobileNavButton
            key={destination.view}
            destination={destination}
            view={view}
            onViewChange={onViewChange}
          />
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={`mobile-nav-btn${moreActive ? " active" : ""}`}
              aria-label="More destinations"
              aria-current={moreActive ? "page" : undefined}
            >
              <MoreHorizontal size={20} />
              <span>More</span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="mobile-nav-menu"
            side="top"
            align="end"
            sideOffset={8}
          >
            {moreDestinations.map((destination, index) => {
              const Icon = destination.icon;
              return (
                <Fragment key={destination.view}>
                  {index === mobileFeatureDestinations.length &&
                    mobileFeatureDestinations.length > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuItem
                    className={`mobile-nav-menu-item${
                      view === destination.view ? " active" : ""
                    }`}
                    onSelect={() => onViewChange(destination.view)}
                  >
                    <Icon />
                    {destination.label}
                  </DropdownMenuItem>
                </Fragment>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>
    </>
  );
}
