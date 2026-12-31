import { type ReactNode, useId, useMemo, useState } from "react";
import type { Snapshot } from "../../contracts/protocol";
import { currentActivity, stepLabel } from "../../../../src/presentation/activity";
import { Button, IconButton, Spinner, agentName } from "../design";
import { Orchestrator, Square } from "../design/icons";
import type { RunAction } from "../host/exclusive-action";
import { call, useSnapshot, useTranscript } from "../host/store";
import { isWorking } from "../host/task-status";
import { useT } from "../i18n";
import "./work.css";

type WorkSnapshot = Pick<Snapshot, "tasks" | "nativeAgents" | "activity">;

export function summarizeWork({ tasks, nativeAgents, activity }: WorkSnapshot) {
  return {
    working: tasks.filter((task) => !task.discarded && isWorking(task.state)),
    natives: nativeAgents.filter((agent) => agent.state === "running"),
    activity,
  };
}

export function WorkDetails({ working, natives, activity }: ReturnType<typeof summarizeWork>) {
  const t = useT();
  return (
    <div className="remote-work-list remote-reveal">
      {working.map((task) => {
        const step = activity[task.id];
        return (
          <div key={task.id} className="remote-work-line">
            <strong>{task.name ?? agentName(task.engine)}</strong>
            <span>{step && task.state === "running" ? stepLabel(step) : t(`orchestrator.state.${task.state}`)}</span>
          </div>
        );
      })}
      {natives.map((agent) => (
        <div key={agent.id} className="remote-work-line">
          <strong>{agent.name ?? agent.title}</strong>
          <span>{agent.detail ?? agent.title}</span>
        </div>
      ))}
    </div>
  );
}

interface LiveStatusProps {
  steer: ReactNode;
  disabled: boolean;
  busy: boolean;
  run: RunAction;
  onShowTasks: () => void;
}

export function LiveStatus({ disabled, busy, run, onShowTasks, steer }: LiveStatusProps) {
  const t = useT();
  const snapshot = useSnapshot();
  const rows = useTranscript();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const { principal, tasks, nativeAgents } = snapshot;
  const { activity } = snapshot;
  const work = useMemo(() => summarizeWork({ tasks, nativeAgents, activity }), [tasks, nativeAgents, activity]);
  const { working, natives } = work;
  const active = working.length;
  const agents = active + natives.length;
  const hasWork = agents > 0;
  if (!principal.busy && !hasWork) return null;
  const label = principal.busy
    ? currentActivity(rows.filter((row) => row.actorId === principal.id), principal.state)
    : "";
  return (
    <div className="remote-work">
      <div className="remote-live">
        <Spinner />
        {hasWork ? (
          <>
            <button type="button" className="remote-work-summary" aria-expanded={expanded}
              aria-controls={panelId} onClick={() => setExpanded(!expanded)}>
              <span className="remote-counts truncate font-medium">{t("remote.subagents")} · {agents}</span>
              <span className="remote-compact-counts">
                <span>{t("remote.work.agents")} · {agents}</span>
              </span>
              {label && <span className="truncate text-sm text-muted">{label}</span>}
            </button>
            <IconButton size="sm" label={t("remote.orchestrator")} onClick={onShowTasks}>
              <Orchestrator />
            </IconButton>
          </>
        ) : <span className="min-w-0 flex-1 truncate" role="status">{label}</span>}
        {steer}
        {(principal.busy || active > 0) && (
          <Button type="button" size="sm" variant="danger" icon={<Square />} disabled={disabled || busy}
            className="remote-stop" aria-label={t("remote.stop")}
            onClick={() => void run(() => call("stopSessionWork"))}>
            <span>{t("remote.stop")}</span>
          </Button>
        )}
      </div>
      {hasWork && <div id={panelId} hidden={!expanded}>{expanded && <WorkDetails {...work} />}</div>}
    </div>
  );
}
