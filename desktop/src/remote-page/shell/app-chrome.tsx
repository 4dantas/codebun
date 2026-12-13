import { Alert, Tabs } from "@heroui/react";
import { useSnapshot } from "../host/store";
import { useRemoteConnection } from "../host/remote-bridge";
import { useT } from "../i18n";
import { CountBadge, IconButton, Spinner, StatusDot, Tile } from "../design";
import {
  ArrowLeft,
  FolderOpen,
  Gauge,
  History,
  MessageSquareText,
  SquarePen,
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

export function TopBar({
  connection,
  disabled,
  isChat,
  sessionsFailed,
  onBack,
  onNewSession,
}: {
  connection: Connection;
  disabled: boolean;
  isChat: boolean;
  sessionsFailed: boolean;
  onBack: () => void;
  onNewSession: () => void;
}) {
  const t = useT();
  const snapshot = useSnapshot();
  const online = connection === "online";
  const failed = snapshot.sessionState === "failed";
  return (
    <header className="remote-top">
      {isChat ? (
        <IconButton
          label={t("remote.back")}
          tooltipSide="bottom"
          onClick={onBack}
        >
          <ArrowLeft />
        </IconButton>
      ) : (
        <Tile>
          <FolderOpen className="size-5 text-accent" />
        </Tile>
      )}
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
                  snapshot.principal.busy ? t("remote.activity.running") : snapshot.notice,
                ].filter(Boolean).join(" · ")
              : t(
                  connection === "connecting"
                    ? "remote.connecting"
                    : "remote.statusOffline",
                )}
            {isChat && ` · ${snapshot.conversation.workspace.name}`}
          </span>
        </p>
      </div>
      {isChat && (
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
