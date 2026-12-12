import { useEffect, useState } from "react";
import type { SessionSummary } from "../../../contracts/protocol";
import { call, useSnapshot } from "../../host/store";
import { useT } from "../../i18n";
import {
  Button,
  EmptyState,
  Problem,
  Select,
  SessionsArt,
  Skeleton,
} from "../../design";
import { Folder, SquarePen } from "../../design/icons";
import {
  useExclusiveAction,
  type ExclusiveAction,
} from "../../host/exclusive-action";
import { ProjectGroups } from "./project-groups";
import {
  RenameSessionModal,
  type RenameRequest,
} from "./rename-session-modal";
import { SessionActions } from "./session-actions";
import {
  listSessionsInFilter,
  sessionFilters,
  type SessionFilter,
} from "./session-filter";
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

function SessionFilterSelect({
  filter,
  onChange,
}: {
  filter: SessionFilter;
  onChange: (filter: SessionFilter) => void;
}) {
  const t = useT();
  const labels = {
    all: t("remote.filter.all"),
    snoozed: t("remote.filter.snoozed"),
    archived: t("remote.filter.archived"),
  } satisfies Record<SessionFilter, string>;
  return (
    <Select
      label={t("remote.filter")}
      value={filter}
      onChange={onChange}
      options={sessionFilters.map((value) => ({ value, label: labels[value] }))}
      className="w-full"
    />
  );
}

function FilteredSessions({
  sessions,
  disabled,
  action,
  onSelect,
}: {
  sessions: SessionSummary[];
  disabled: boolean;
  action: ExclusiveAction;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState<SessionFilter>("all");
  const [renameRequest, setRenameRequest] = useState<RenameRequest>();
  const shown = listSessionsInFilter(sessions.map(rowFromSummary), filter);
  const closeRename = () =>
    setRenameRequest((request) => request && { ...request, isOpen: false });
  const rename = async (title: string) => {
    const id = renameRequest!.id;
    setRenameRequest((request) => request && { ...request, wasSubmitted: true });
    if (await action.run(() => call("sessionRename", { id, title })))
      closeRename();
  };
  return (
    <>
      <SessionFilterSelect filter={filter} onChange={setFilter} />
      {shown.length ? (
        <SessionList
          label={t("remote.sessions")}
          sessions={shown}
          disabled={disabled}
          onSelect={onSelect}
          actions={(session) => (
            <SessionActions
              session={session}
              disabled={disabled}
              runChange={action.run}
              onRename={() => setRenameRequest({ ...session, isOpen: true })}
            />
          )}
        />
      ) : (
        <EmptyState
          compact
          className="remote-empty"
          illustration={<SessionsArt />}
          title={t("shell.empty.sessions.title")}
        />
      )}
      <RenameSessionModal
        request={renameRequest}
        busy={action.busy}
        error={renameRequest?.isOpen && renameRequest.wasSubmitted ? action.error : ""}
        onRename={(title) => void rename(title)}
        onClose={closeRename}
      />
    </>
  );
}

function CurrentSessions({
  disabled,
  action,
  onSelect,
}: {
  disabled: boolean;
  action: ExclusiveAction;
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
    <FilteredSessions
      sessions={sessions}
      disabled={disabled}
      action={action}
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
  const action = useExclusiveAction();
  const { busy, error, run } = action;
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
            action={action}
            onSelect={(id) =>
              void openAfter(() => call("sessionOpen", { id }))
            }
          />
        }
      />
    </div>
  );
}
