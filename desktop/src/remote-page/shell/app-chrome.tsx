import type { ReactNode } from "react";
import { Alert, Tabs } from "@heroui/react";
import type { useWorkspaceLayout } from "./workspace-layout";
import { useSnapshot } from "../host/store";
import { useRemoteConnection } from "../host/remote-bridge";
import { useT } from "../i18n";
import { CountBadge, IconButton, Logo, Spinner, StatusDot, Tile } from "../design";
import {
  ArrowLeft,
  FolderOpen,
  Gauge,
  History,
  MessageSquareText,
  SquarePen,
  Search,
  PanelLeft,
  X,
  Orchestrator as OrchestratorIcon,
} from "../design/icons";

export type View = "agent" | "orchestrator" | "sessions" | "usage";
export const views = {
  sessions: History,
  agent: MessageSquareText,
  orchestrator: OrchestratorIcon,
  usage: Gauge,
};

type Connection = ReturnType<typeof useRemoteConnection>;

type ViewCounts = Partial<Record<View, number>>;
type WorkspaceLayout = ReturnType<typeof useWorkspaceLayout>;

function PanelControls({ layout, counts }: { layout: WorkspaceLayout; counts: ViewCounts }) {
  const t = useT();
  return (["orchestrator", "usage"] as const).map((panel) => {
    const Icon = views[panel];
    const label = t(panel === "usage" ? "remote.usage" : "remote.orchestrator");
    return (
      <IconButton key={panel} label={counts[panel] ? `${label}: ${counts[panel]}` : label}
        active={layout.sidePanel === panel} tooltipSide="bottom" onClick={() => layout.togglePanel(panel)}>
        <CountBadge count={counts[panel]}><Icon /></CountBadge>
      </IconButton>
    );
  });
}

function HeaderStart({ layout, waiting }: { layout: WorkspaceLayout; waiting?: number }) {
  const t = useT();
  if (layout.isDesktop) return (
    <div className="remote-sidebar-heading" data-expanded={layout.showSessions || undefined}>
      <Logo size={16} />
      {layout.showSessions && <span className="flex-1">{t("remote.sessions")}</span>}
      <IconButton label={t("remote.sessions")} tooltipSide="bottom" active={layout.showSessions}
        aria-keyshortcuts="Control+B Meta+B" onClick={layout.toggleSessions}>
        <CountBadge count={waiting} tone="warning"><PanelLeft /></CountBadge>
      </IconButton>
    </div>
  );
  if (layout.view === "agent") return (
    <IconButton label={t("remote.back")} tooltipSide="bottom" onClick={() => layout.setView("sessions")}>
      <ArrowLeft />
    </IconButton>
  );
  return <Tile><FolderOpen className="size-5 text-accent" /></Tile>;
}

export function TopBar({
  connection, disabled, layout, counts, sessionsFailed, onNewSession, onSearch, isSearching,
}: {
  connection: Connection;
  disabled: boolean;
  layout: WorkspaceLayout;
  counts: ViewCounts;
  sessionsFailed: boolean;
  onNewSession: () => void;
  onSearch: () => void;
  isSearching: boolean;
}) {
  const isChat = layout.view === "agent";
  const t = useT();
  const snapshot = useSnapshot();
  const online = connection === "online";
  const failed = snapshot.sessionState === "failed";
  const { workspace } = snapshot.conversation;
  const activeFolder = workspace.folders.length > 1 && workspace.folders.find((folder) => folder.id === workspace.activeRootId);
  const location = [workspace.name, activeFolder && activeFolder.name].filter(Boolean).join(" / ");
  return (
    <header className="remote-top">
      <HeaderStart layout={layout} waiting={counts.sessions} />
      <div className="min-w-0 flex-1">
        <h1 className="truncate">
          {isChat
            ? snapshot.conversation.title || t("chat.untitled")
            : snapshot.conversation.workspace.name}
        </h1>
        <p className="remote-status" role="status">
          <StatusDot
            tone={
              connection === "revoked" || (online && sessionsFailed)
                ? "error"
                : !online
                  ? "warning"
                  : snapshot.principal.busy
                    ? "accent"
                    : failed ? "error" : "success"
            }
            pulse={
              connection === "connecting" || (online && !sessionsFailed && snapshot.principal.busy)
            }
          />
          <span className="truncate">
            {online && sessionsFailed
              ? t("remote.sessionsUnavailable")
              : online
              ? [
                  failed && t("remote.failed"),
                  isChat && location,
                  snapshot.principal.busy ? t("remote.activity.running") : snapshot.notice,
                ].filter(Boolean).join(" · ")
              : t(
                  connection === "connecting"
                    ? "remote.connecting"
                    : "remote.statusOffline",
                )}
          </span>
        </p>
      </div>
      {isChat && (
        <IconButton label={t("remote.findMessage")} tooltipSide="bottom" active={isSearching}
          aria-keyshortcuts="Control+F Meta+F" onClick={onSearch}>
          <Search />
        </IconButton>
      )}
      {layout.isDesktop && <PanelControls layout={layout} counts={counts} />}
      {isChat && !layout.showSessions && (
        <IconButton
          label={t("remote.new")}
          disabled={disabled}
          tooltipSide="bottom"
          onClick={onNewSession}
        >
          <SquarePen />
        </IconButton>
      )}
    </header>
  );
}

export function SidePane({ title, children, onClose }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <aside className="remote-side" aria-label={title}>
      <header className="remote-side-heading">
        <h2>{title}</h2>
        <IconButton size="sm" label={t("remote.close")} onClick={onClose}><X /></IconButton>
      </header>
      {children}
    </aside>
  );
}

export function ConnectionBanner({ connection }: { connection: Connection }) {
  const t = useT();
  if (connection !== "offline" && connection !== "revoked") return null;
  const revoked = connection === "revoked";
  return (
    <Alert
      status={revoked ? "danger" : "warning"}
      role="status"
      className="remote-banner"
    >
      {revoked ? <Alert.Indicator /> : <Spinner />}
      <Alert.Content>
        <Alert.Description>
          {t(revoked ? "remote.revoked" : "remote.offline")}
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}

export function ViewTabs({
  counts,
}: {
  counts: Partial<Record<View, number>>;
}) {
  const t = useT();
  return (
    <nav className="remote-nav" aria-label={t("settings.remote")}>
      <Tabs.List aria-label={t("settings.remote")}>
        {(Object.keys(views) as View[]).map((id) => {
          const Icon = views[id];
          const count = counts[id];
          return (
            <Tabs.Tab
              key={id}
              id={id}
              aria-label={count ? `${t(`remote.${id}`)}: ${count}` : undefined}
            >
              <CountBadge
                count={count}
                tone={id === "orchestrator" ? "accent" : "warning"}
              >
                <Icon />
              </CountBadge>
              <span>{t(`remote.${id}`)}</span>
              <Tabs.Indicator />
            </Tabs.Tab>
          );
        })}
      </Tabs.List>
    </nav>
  );
}
