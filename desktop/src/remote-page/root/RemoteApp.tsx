import { useCallback, useRef, useState } from "react";
import { getWorkspaceScopeId } from "../../../../src/domain/workspace-scope";
import { call, useSnapshot } from "../host/store";
import { useRemoteConnection } from "../host/remote-bridge";
import { isWorking } from "../host/task-status";
import { useExclusiveAction } from "../host/exclusive-action";
import { ChatThread } from "../conversation/chat-thread";
import { Composer } from "../conversation/composer";
import { useThreadSearch } from "../conversation/thread-search";
import { pendingPlan } from "../conversation/pending-plan";
import { Orchestrator } from "../screens/orchestrator/orchestrator-view";
import { Sessions } from "../screens/sessions/sessions-view";
import { Usage } from "../screens/usage/usage-view";
import { TopBar, ConnectionBanner, SidePane } from "../shell/app-chrome";
import { useRemoteViewport } from "../shell/viewport";
import { useWorkspaceLayout } from "../shell/workspace-layout";
import { Problem } from "../design";
import { useT } from "../i18n";
import "./workspace.css";
import "./phone.css";

function Agent({ disabled, shown, isPhone, search, onShowTasks }: {
  isPhone: boolean;
  disabled: boolean;
  shown: boolean;
  search: ReturnType<typeof useThreadSearch>;
  onShowTasks: () => void;
}) {
  const { busy, error, run } = useExclusiveAction();
  const quoteMessage = useRef<(text: string) => void>(null);
  const appendQuote = useCallback((text: string) => {
    search.close();
    quoteMessage.current?.(text);
  }, [search.close]);
  return (
    <div className="remote-chat" hidden={!shown}>
      <ChatThread shown={shown} disabled={disabled} busy={busy} run={run}
        search={search} onQuote={appendQuote} />
      <Composer isPhone={isPhone} disabled={disabled} shown={shown} busy={busy} error={error}
        run={run} quoteMessage={quoteMessage} onShowTasks={onShowTasks} />
    </div>
  );
}

function Workspace({ layout, disabled, search, onLoadFailureChange }: {
  layout: ReturnType<typeof useWorkspaceLayout>;
  disabled: boolean;
  search: ReturnType<typeof useThreadSearch>;
  onLoadFailureChange: (failed: boolean) => void;
}) {
  const t = useT();
  const { view, isDesktop, showSessions, sidePanel, setView, togglePanel } = layout;
  const sessions = (
    <Sessions embedded={isDesktop} disabled={disabled} onOpen={() => setView("agent")}
      onLoadFailureChange={onLoadFailureChange} />
  );
  const orchestrator = <Orchestrator disabled={disabled} />;
  const usage = <Usage disabled={disabled} />;
  const showTasks = () => {
    if (!isDesktop) setView("orchestrator");
    else if (sidePanel !== "orchestrator") togglePanel("orchestrator");
  };
  return (
    <div className="remote-workspace">
      {showSessions && <aside className="remote-sidebar" aria-label={t("remote.sessions")}>{sessions}</aside>}
      <main className="remote-main" aria-labelledby="remote-title">
        <Agent isPhone={!isDesktop} disabled={disabled} shown={view === "agent"} search={search} onShowTasks={showTasks} />
        {view === "sessions" && sessions}
        {view === "orchestrator" && orchestrator}
        {view === "usage" && usage}
      </main>
      {sidePanel && (
        <SidePane title={t(sidePanel === "usage" ? "remote.usage" : "remote.orchestrator")}
          onClose={() => togglePanel(sidePanel)}>
          {sidePanel === "usage" ? usage : orchestrator}
        </SidePane>
      )}
    </div>
  );
}

export function RemoteApp() {
  const snapshot = useSnapshot();
  const connection = useRemoteConnection();
  const frame = useRemoteViewport();
  const layout = useWorkspaceLayout(getWorkspaceScopeId(snapshot.conversation.workspace), snapshot.welcome);
  const search = useThreadSearch(snapshot.conversation.id, layout.view === "agent");
  const [sessionsFailed, setSessionsFailed] = useState(false);
  const { busy, error, run } = useExclusiveAction();
  const disabled = connection !== "online" || snapshot.switching || busy;
  const startSession = async () => {
    if (await run(() => call("sessionNew"))) layout.setView("agent");
  };
  const counts = {
    sessions: snapshot.background.filter((session) => session.waiting).length,
    agent: snapshot.permissions.length + (pendingPlan(snapshot) ? 1 : 0),
    orchestrator: snapshot.tasks.filter((task) => isWorking(task.state)).length,
  };
  return (
    <div ref={frame} className="remote-app" data-desktop={layout.isDesktop || undefined}
      data-phone={layout.isDesktop ? undefined : layout.view}>
      <TopBar connection={connection} disabled={disabled} layout={layout} counts={counts}
        sessionsFailed={sessionsFailed && (layout.showSessions || layout.view === "sessions")}
        onNewSession={() => void startSession()} onSearch={search.toggle} isSearching={search.isOpen} />
      <ConnectionBanner connection={connection} />
      {error && <div className="px-4 pt-3"><Problem text={error} /></div>}
      <Workspace layout={layout} disabled={disabled} search={search}
        onLoadFailureChange={setSessionsFailed} />
    </div>
  );
}
