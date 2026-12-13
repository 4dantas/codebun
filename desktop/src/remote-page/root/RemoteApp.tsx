import { useState } from "react";
import { Tabs } from "@heroui/react";
import { call, useSnapshot } from "../host/store";
import { useRemoteConnection } from "../host/remote-bridge";
import { isWorking } from "../host/task-status";
import { useExclusiveAction } from "../host/exclusive-action";
import { ChatThread } from "../conversation/chat-thread";
import { Composer } from "../conversation/composer";
import { Orchestrator } from "../screens/orchestrator/orchestrator-view";
import { Sessions } from "../screens/sessions/sessions-view";
import { Usage } from "../screens/usage/usage-view";
import { type View, TopBar, ConnectionBanner, ViewTabs } from "../shell/app-chrome";
import { Problem } from "../design";

function Agent({ disabled, shown }: { disabled: boolean; shown: boolean }) {
  const { busy, error, run } = useExclusiveAction();
  return (
    <div className="remote-chat">
      <ChatThread shown={shown} disabled={disabled} busy={busy} run={run} />
      <Composer
        disabled={disabled}
        shown={shown}
        busy={busy}
        error={error}
        run={run}
      />
    </div>
  );
}

export function RemoteApp() {
  const snapshot = useSnapshot();
  const connection = useRemoteConnection();
  const [sessionsFailed, setSessionsFailed] = useState(false);
  const [view, setView] = useState<View>("sessions");
  const { busy, error, run } = useExclusiveAction();
  const disabled = connection !== "online" || snapshot.switching || busy;
  const showAgent = () => setView("agent");
  const startSession = async () => {
    if (await run(() => call("sessionNew"))) showAgent();
  };
  const counts: Partial<Record<View, number>> = {
    sessions: snapshot.background.filter((session) => session.waiting).length,
    agent: snapshot.permissions.length,
    orchestrator: snapshot.tasks.filter((task) => isWorking(task.state)).length,
  };
  return (
    <div className="remote-app">
      <TopBar
        connection={connection}
        disabled={disabled}
        isChat={view === "agent"}
        sessionsFailed={view === "sessions" && sessionsFailed}
        onBack={() => setView("sessions")}
        onNewSession={() => void startSession()}
      />
      <ConnectionBanner connection={connection} />
      {error && (
        <div className="px-4 pt-3">
          <Problem text={error} />
        </div>
      )}
      <Tabs
        selectedKey={view}
        onSelectionChange={(key) => setView(key as View)}
        className="remote-views"
      >
        <ViewTabs counts={counts} />
        <main className="remote-main">
          <Tabs.Panel id="sessions">
            <Sessions disabled={disabled} onOpen={showAgent} onLoadFailureChange={setSessionsFailed} />
          </Tabs.Panel>
          <Tabs.Panel id="agent" shouldForceMount>
            <Agent disabled={disabled} shown={view === "agent"} />
          </Tabs.Panel>
          <Tabs.Panel id="orchestrator">
            <Orchestrator disabled={disabled} />
          </Tabs.Panel>
          <Tabs.Panel id="usage">
            <Usage disabled={disabled} />
          </Tabs.Panel>
        </main>
      </Tabs>
    </div>
  );
}
