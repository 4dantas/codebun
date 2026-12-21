import { useCallback, useRef, useState } from "react";
import { Tabs } from "@heroui/react";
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
import { type View, TopBar, ConnectionBanner, ViewTabs, SidePane } from "../shell/app-chrome";
import { useRemoteViewport } from "../shell/viewport";
import { useWorkspaceLayout } from "../shell/workspace-layout";
import { Problem } from "../design";
import { useT } from "../i18n";
import "./workspace.css";

function Agent({ disabled, shown, search, onShowTasks }: {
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
    <div className="remote-chat">
      <ChatThread shown={shown} disabled={disabled} busy={busy} run={run}
        search={search} onQuote={appendQuote} />
      <Composer disabled={disabled} shown={shown} busy={busy} error={error}
        run={run} quoteMessage={quoteMessage} onShowTasks={onShowTasks} />
    </div>
  );
}

function Workspace({ layout, counts, disabled, search, onLoadFailureChange }: {
  counts: Partial<Record<View, number>>;
  layout: ReturnType<typeof useWorkspaceLayout>;
  disabled: boolean;
  search: ReturnType<typeof useThreadSearch>;
  onLoadFailureChange: (failed: boolean) => void;
}) {
  const t = useT();
  const { view, isDesktop, showSessions, sidePanel, setView, togglePanel } = layout;
  const sessions = <Sessions disabled={disabled} onOpen={() => setView("agent")} onLoadFailureChange={onLoadFailureChange} />;
  const orchestrator = <Orchestrator disabled={disabled} />;
  const usage = <Usage disabled={disabled} embedded={isDesktop} />;
  const showTasks = () => {
    if (!isDesktop) setView("orchestrator");
    else if (sidePanel !== "orchestrator") togglePanel("orchestrator");
  };
  return (
    <div className="remote-workspace">
      {showSessions && <aside className="remote-sidebar" aria-label={t("remote.sessions")}>{sessions}</aside>}
      <Tabs selectedKey={view} onSelectionChange={(key) => setView(key as View)} className="remote-views">
        <ViewTabs counts={counts} />
        <main className="remote-main">
          <Tabs.Panel id="sessions">{!isDesktop && sessions}</Tabs.Panel>
          <Tabs.Panel id="agent" shouldForceMount>
            <Agent disabled={disabled} shown={view === "agent"} search={search} onShowTasks={showTasks} />
          </Tabs.Panel>
          <Tabs.Panel id="orchestrator">{!isDesktop && orchestrator}</Tabs.Panel>
          <Tabs.Panel id="usage">{!isDesktop && usage}</Tabs.Panel>
        </main>
      </Tabs>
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
  const layout = useWorkspaceLayout();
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
    <div ref={frame} className="remote-app" data-desktop={layout.isDesktop || undefined}>
      <TopBar connection={connection} disabled={disabled} layout={layout} counts={counts}
        sessionsFailed={sessionsFailed && (layout.showSessions || layout.view === "sessions")}
        onNewSession={() => void startSession()} onSearch={search.toggle} isSearching={search.isOpen} />
      <ConnectionBanner connection={connection} />
      {error && <div className="px-4 pt-3"><Problem text={error} /></div>}
      <Workspace layout={layout} counts={counts} disabled={disabled} search={search}
        onLoadFailureChange={setSessionsFailed} />
    </div>
  );
}
