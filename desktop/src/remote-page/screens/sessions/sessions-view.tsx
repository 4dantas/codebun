import { useEffect, useState } from "react";
import { Input } from "@heroui/react";
import type { SessionSummary } from "../../../contracts/protocol";
import { call, useSnapshot } from "../../host/store";
import { useT } from "../../i18n";
import {
  agentName,
  Button,
  EmptyState,
  Problem,
  Select,
  SessionsArt,
  Skeleton,
} from "../../design";
import { Folder, Search, SquarePen } from "../../design/icons";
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
  searchSessions,
  sessionFilters,
  type SessionFilter,
} from "./session-filter";
import { rowFromSummary, SessionList } from "./session-list";

const sessionRefreshMs = 5000;

function pollSessions(setSessions: (sessions: SessionSummary[]) => void, setFailed: (failed: boolean) => void) {
  let mounted = true;
  let isRefreshing = false;
  let timer: ReturnType<typeof setTimeout>;
  const refresh = async () => {
    clearTimeout(timer);
    if (document.hidden || isRefreshing) return;
    isRefreshing = true;
    try {
      const summaries = await call("sessions");
      if (!mounted) return;
      setSessions(summaries);
      setFailed(false);
    } catch {
      if (mounted) setFailed(true);
    }
    isRefreshing = false;
    if (mounted && !document.hidden) timer = setTimeout(refresh, sessionRefreshMs);
  };
  document.addEventListener("visibilitychange", refresh);
  void refresh();
  return () => {
    document.removeEventListener("visibilitychange", refresh);
    mounted = false;
    clearTimeout(timer);
  };
}

function usePolledSessions(conversationId: string, disabled: boolean) {
  const [sessions, setSessions] = useState<SessionSummary[]>();
  const [hasFailed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (disabled) return;
    return pollSessions(setSessions, setFailed);
  }, [conversationId, disabled, attempt]);
  const retry = () => {
    setFailed(false);
    setAttempt((count) => count + 1);
  };
  return { sessions, hasFailed, retry };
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
  const [query, setQuery] = useState("");
  const shown = searchSessions(listSessionsInFilter(sessions, filter), query, agentName).map(rowFromSummary);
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
      <div className="remote-session-filter">
        <label className="remote-session-search">
          <Search aria-hidden className="size-4" />
          <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            aria-label={t("remote.findSessions")} placeholder={t("remote.findSessions")} />
        </label>
        <SessionFilterSelect filter={filter} onChange={setFilter} />
      </div>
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
          title={t(query.trim() ? "rich.noMatches" : "shell.empty.sessions.title")}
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
  onLoadFailureChange,
  disabled,
  action,
  onSelect,
}: {
  disabled: boolean;
  action: ExclusiveAction;
  onSelect: (id: string) => void;
  onLoadFailureChange: (hasFailed: boolean) => void;
}) {
  const t = useT();
  const conversationId = useSnapshot((snapshot) => snapshot.conversation.id);
  const { sessions, hasFailed, retry } = usePolledSessions(conversationId, disabled);
  useEffect(() => {
    onLoadFailureChange(hasFailed);
    return () => onLoadFailureChange(false);
  }, [hasFailed, onLoadFailureChange]);
  if (hasFailed)
    return (
      <>
        <Problem text={t("remote.sessionsFailed")} />
        <Button disabled={disabled} onClick={retry}>{t("remote.retry")}</Button>
      </>
    );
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
  embedded,
  onLoadFailureChange,
  disabled,
  onOpen,
}: {
  disabled: boolean;
  embedded: boolean;
  onOpen: () => void;
  onLoadFailureChange: (hasFailed: boolean) => void;
}) {
  const t = useT();
  const action = useExclusiveAction();
  const { busy, error, run } = action;
  const isLocked = disabled || busy;
  const openAfter = async (action: () => Promise<unknown>) => {
    if (await run(action)) onOpen();
  };
  const conversationId = useSnapshot((snapshot) => snapshot.conversation.id);
  const isWelcome = useSnapshot((snapshot) => snapshot.welcome);
  const openSession = (sessionId: string) => {
    if (!isWelcome && sessionId === conversationId) onOpen();
    else void openAfter(() => call("sessionOpen", { id: sessionId }));
  };
  return (
    <div className="remote-scroll remote-session-browser">
      <WorkspaceFolders
        disabled={isLocked}
        onSelect={(id) => void run(() => call("rootSelect", { id }))}
      />
      {embedded && (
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
      )}
      <Problem text={error} />
      <ProjectGroups
        disabled={isLocked}
        onOpenSession={openSession}
        onOpenProject={(path) =>
          void run(() => call("workspaceOpen", { path }))
        }
        currentSessions={
          <CurrentSessions
            onLoadFailureChange={onLoadFailureChange}
            disabled={isLocked}
            action={action}
            onSelect={openSession}
          />
        }
      />
    </div>
  );
}
