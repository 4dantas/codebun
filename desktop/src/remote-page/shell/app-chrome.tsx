import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Alert } from "@heroui/react";
import type { useWorkspaceLayout, View } from "./workspace-layout";
import { useSnapshot } from "../host/store";
import { useRemoteConnection } from "../host/remote-bridge";
import { useT } from "../i18n";
import { Button, CountBadge, IconButton, Logo, Menu, Spinner, StatusDot } from "../design";
import {
  ArrowLeft,
  Ellipsis,
  Gauge,
  SquarePen,
  Search,
  PanelLeft,
  X,
  Orchestrator as OrchestratorIcon,
} from "../design/icons";

type Connection = ReturnType<typeof useRemoteConnection>;

type ViewCounts = Partial<Record<View, number>>;
type WorkspaceLayout = ReturnType<typeof useWorkspaceLayout>;

function PanelControls({ layout, counts }: { layout: WorkspaceLayout; counts: ViewCounts }) {
  const t = useT();
  return (["orchestrator", "usage"] as const).map((panel) => {
    const Icon = panel === "usage" ? Gauge : OrchestratorIcon;
    const label = t(panel === "usage" ? "remote.usage" : "remote.orchestrator");
    return (
      <IconButton key={panel} label={counts[panel] ? `${label}: ${counts[panel]}` : label}
        active={layout.sidePanel === panel} tooltipSide="bottom" onClick={() => layout.togglePanel(panel)}>
        <CountBadge count={counts[panel]}><Icon /></CountBadge>
      </IconButton>
    );
  });
}

function HeaderStart({ layout, counts }: Pick<HeaderProps, "layout" | "counts">) {
  const t = useT();
  const isWelcome = useSnapshot((snapshot) => snapshot.welcome);
  if (layout.isDesktop) return (
    <div className="remote-sidebar-heading" data-expanded={layout.showSessions || undefined}>
      <Logo size={16} />
      {layout.showSessions && <span className="flex-1">{t("remote.sessions")}</span>}
      <IconButton label={t("remote.sessions")} tooltipSide="bottom" active={layout.showSessions}
        aria-keyshortcuts="Control+B Meta+B" onClick={layout.toggleSessions}>
        <CountBadge count={counts.sessions} tone="warning"><PanelLeft /></CountBadge>
      </IconButton>
    </div>
  );
  if (isWelcome) return <Logo size={16} className="mx-2" />;
  const isChat = layout.view === "agent";
  const count = isChat ? counts.sessions : counts.agent;
  const label = t(isChat ? "remote.back" : "remote.backToChat");
  return (
    <IconButton label={count ? `${label}: ${count}` : label} tooltipSide="bottom"
      onClick={() => layout.setView(isChat ? "sessions" : "agent")}>
      <CountBadge count={count} tone="warning">{isChat ? <ArrowLeft /> : <X />}</CountBadge>
    </IconButton>
  );
}

function ConversationMenu({ layout, counts, disabled, onNewSession }: HeaderProps) {
  const t = useT();
  return (
    <Menu
      align="end"
      label={t("remote.more")}
      trigger={
        <IconButton label={t("remote.more")} tooltipSide="bottom">
          <CountBadge count={counts.orchestrator}><Ellipsis /></CountBadge>
        </IconButton>
      }
      items={[
        { id: "new", label: t("remote.new"), icon: <SquarePen />, disabled, onSelect: onNewSession },
        {
          id: "orchestrator", label: t("remote.orchestrator"), icon: <OrchestratorIcon />,
          hint: counts.orchestrator ? String(counts.orchestrator) : undefined,
          onSelect: () => layout.setView("orchestrator"),
        },
        { id: "usage", label: t("remote.usage"), icon: <Gauge />, onSelect: () => layout.setView("usage") },
      ]}
    />
  );
}

function connectionTone(connection: Connection, sessionsFailed: boolean, busy: boolean, failed: boolean) {
  if (connection === "revoked" || (connection === "online" && sessionsFailed)) return "error";
  if (connection !== "online") return "warning";
  if (busy) return "accent";
  return failed ? "error" : "success";
}

function ConnectionStatus({ connection, sessionsFailed, view }: {
  connection: Connection;
  sessionsFailed: boolean;
  view: View;
}) {
  const t = useT();
  const snapshot = useSnapshot();
  const online = connection === "online";
  const failed = snapshot.sessionState === "failed";
  const { workspace, title } = snapshot.conversation;
  const activeFolder = workspace.folders.length > 1 && workspace.folders.find((folder) => folder.id === workspace.activeRootId);
  const location = [workspace.name, activeFolder && activeFolder.name].filter(Boolean).join(" / ");
  return (
    <p className="remote-status" role="status">
      <StatusDot
        tone={connectionTone(connection, sessionsFailed, snapshot.principal.busy, failed)}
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
              view === "agent" || snapshot.welcome ? location : title || t("chat.untitled"),
              snapshot.principal.busy ? t("remote.activity.running") : snapshot.notice,
            ].filter(Boolean).join(" · ")
          : t(
              connection === "connecting"
                ? "remote.connecting"
                : "remote.statusOffline",
            )}
      </span>
    </p>
  );
}

interface HeaderProps {
  connection: Connection;
  disabled: boolean;
  layout: WorkspaceLayout;
  counts: ViewCounts;
  sessionsFailed: boolean;
  onNewSession: () => void;
  onSearch: () => void;
  isSearching: boolean;
}

function ViewTitle({ view }: { view: View }) {
  const t = useT();
  const conversation = useSnapshot((snapshot) => snapshot.conversation);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousView = useRef(view);
  useLayoutEffect(() => {
    if (previousView.current !== view) heading.current?.focus({ preventScroll: true });
    previousView.current = view;
  }, [view]);
  const titles = {
    agent: conversation.title || t("chat.untitled"),
    sessions: t("remote.sessions"),
    orchestrator: t("remote.orchestrator"),
    usage: t("remote.usage"),
  };
  return <h1 ref={heading} tabIndex={-1} id="remote-title" className="truncate">{titles[view]}</h1>;
}

function HeaderActions(props: HeaderProps) {
  const { disabled, layout, counts, onNewSession, onSearch, isSearching } = props;
  const t = useT();
  if (layout.view === "sessions") return (
    <Button size="sm" variant="primary" icon={<SquarePen />} disabled={disabled} onClick={onNewSession}>
      {t("remote.new")}
    </Button>
  );
  if (layout.view !== "agent") return null;
  return (
    <>
      <IconButton label={t("remote.findMessage")} tooltipSide="bottom" active={isSearching}
        aria-keyshortcuts="Control+F Meta+F" onClick={onSearch}>
        <Search />
      </IconButton>
      {layout.isDesktop ? <PanelControls layout={layout} counts={counts} /> : <ConversationMenu {...props} />}
      {layout.isDesktop && !layout.showSessions && (
        <IconButton label={t("remote.new")} disabled={disabled} tooltipSide="bottom" onClick={onNewSession}>
          <SquarePen />
        </IconButton>
      )}
    </>
  );
}

export function TopBar(props: HeaderProps) {
  const { layout, counts, connection, sessionsFailed } = props;
  const t = useT();
  return (
    <header className="remote-top" aria-label={t("settings.remote")}>
      <HeaderStart layout={layout} counts={counts} />
      <div className="min-w-0 flex-1">
        <ViewTitle view={layout.view} />
        <ConnectionStatus connection={connection} sessionsFailed={sessionsFailed} view={layout.view} />
      </div>
      <HeaderActions {...props} />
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
