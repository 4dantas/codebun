import { useEffect, useState } from "react";
import type { SessionSummary } from "../../../contracts/protocol";
import { call, useSnapshot } from "../../host/store";
import { useT } from "../../i18n";
import { Button, EmptyState, Problem, SessionsArt, Skeleton } from "../../design";
import { Folder, SquarePen } from "../../design/icons";
import { useExclusiveAction } from "../../host/exclusive-action";
import { ProjectGroups } from "./project-groups";
import { rowFromSummary, SessionList } from "./session-list";

const sessionRefreshMs = 5000;

function usePolledSessions(conversationId: string, disabled: boolean) {
  const [sessions, setSessions] = useState<SessionSummary[]>();
  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      if (!disabled)
        void call("sessions")
          .then((summaries) => {
            if (mounted) setSessions(summaries);
          })
          .catch(() => {});
    };
    refresh();
    const timer = setInterval(refresh, sessionRefreshMs);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [conversationId, disabled]);
  return sessions;
}

function WorkspaceFolders({
  disabled,
  onSelect,
}: {
  disabled: boolean;
  onSelect: (rootId: string) => void;
}) {
  const t = useT();
  const workspace = useSnapshot((snapshot) => snapshot.conversation.workspace);
  if (workspace.folders.length < 2) return null;
  return (
    <div
      role="group"
      aria-label={t("remote.folders")}
      className="remote-folders"
    >
      {workspace.folders.map((folder) => {
        const isActive = folder.id === workspace.activeRootId;
        return (
          <Button
            key={folder.id}
            variant={isActive ? "secondary" : "ghost"}
            aria-pressed={isActive}
            disabled={disabled || !folder.available}
            icon={<Folder />}
            onClick={() => {
              if (!isActive) onSelect(folder.id);
            }}
          >
            {folder.name}
          </Button>
        );
      })}
    </div>
  );
}

function CurrentSessions({
  disabled,
  onSelect,
}: {
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  const conversationId = useSnapshot((snapshot) => snapshot.conversation.id);
  const sessions = usePolledSessions(conversationId, disabled);
  if (!sessions)
    return [0, 1, 2].map((slot) => (
      <Skeleton key={slot} className="remote-skeleton" />
    ));
  if (!sessions.length)
    return (
      <EmptyState
        compact
        className="remote-empty"
        illustration={<SessionsArt />}
        title={t("shell.empty.sessions.title")}
      />
    );
  return (
    <SessionList
      label={t("remote.sessions")}
      sessions={sessions.map(rowFromSummary)}
      disabled={disabled}
      onSelect={onSelect}
    />
  );
}

export function Sessions({
  disabled,
  onOpen,
}: {
  disabled: boolean;
  onOpen: () => void;
}) {
  const t = useT();
  const { busy, error, run } = useExclusiveAction();
  const isLocked = disabled || busy;
  const openAfter = async (action: () => Promise<unknown>) => {
    if (await run(action)) onOpen();
  };
  return (
    <div className="remote-scroll">
      <WorkspaceFolders
        disabled={isLocked}
        onSelect={(id) => void run(() => call("rootSelect", { id }))}
      />
      <Button
        variant="primary"
        className="w-full"
        loading={busy}
        disabled={disabled}
        icon={<SquarePen />}
        onClick={() => void openAfter(() => call("sessionNew"))}
      >
        {t("remote.new")}
      </Button>
      <Problem text={error} />
      <ProjectGroups
        disabled={isLocked}
        onOpenProject={(path) =>
          void run(() => call("workspaceOpen", { path }))
        }
        currentSessions={
          <CurrentSessions
            disabled={isLocked}
            onSelect={(id) =>
              void openAfter(() => call("sessionOpen", { id }))
            }
          />
        }
      />
    </div>
  );
}
