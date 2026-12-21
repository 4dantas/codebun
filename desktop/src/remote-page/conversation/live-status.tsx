import { useId, useMemo, useState } from "react";
import type { Snapshot, Task } from "../../contracts/protocol";
import { currentActivity, stepLabel } from "../../../../src/presentation/activity";
import { Button, IconButton, Spinner, StatusDot, agentName } from "../design";
import { Orchestrator, Square } from "../design/icons";
import type { RunAction } from "../host/exclusive-action";
import { call, useSnapshot, useTranscript } from "../host/store";
import { isWorking } from "../host/task-status";
import { useT } from "../i18n";
import "./work.css";

function pendingDeliveries(tasks: Task[]) {
  const reviews = new Map<string, Task>();
  for (const task of tasks) {
    const target = task.review?.reviewTarget;
    if (!target) continue;
    const previous = reviews.get(target);
    if (!previous || task.createdAt > previous.createdAt) reviews.set(target, task);
  }
  return tasks.flatMap((task) => {
    const changes = task.changeSet;
    if (task.discarded || !changes || isWorking(task.state) || task.state === "cancelling") return [];
    const conflict = changes.status === "conflict";
    if (!conflict && (task.state !== "completed" || changes.status !== "pending" || changes.filesChanged === 0)) return [];
    const review = reviews.get(task.id)?.review;
    const findings = review?.findings.filter((finding) => finding.state === "open" || finding.state === "fixing") ?? [];
    return [{ task, changes, conflict, findings }];
  });
}

type Delivery = ReturnType<typeof pendingDeliveries>[number];
type WorkSnapshot = Pick<Snapshot, "tasks" | "nativeAgents" | "activity">;

function DeliveryDetails({ task, changes, conflict, findings }: Delivery) {
  const t = useT();
  return (
    <div className="remote-delivery">
      <div className="remote-work-line">
        <strong>{task.name ?? agentName(task.engine)}</strong>
        <span className={conflict ? "text-error" : "text-muted"}>
          {t(conflict ? "remote.work.conflict" : "remote.work.deliveries")}
        </span>
        {changes.filesChanged !== undefined && <span>{t("remote.work.files")} · {changes.filesChanged}</span>}
        {changes.linesAdded !== undefined && <code className="text-success">+{changes.linesAdded}</code>}
        {changes.linesRemoved !== undefined && <code className="text-error">−{changes.linesRemoved}</code>}
      </div>
      {findings.length > 0 && (
        <details>
          <summary className="text-warning">{t("remote.work.review")} · {findings.length}</summary>
          {findings.map((finding) => (
            <div key={finding.id} className="remote-inset">
              <strong>{finding.title}</strong>
              {finding.file && <code>{finding.file}{finding.line ? `:${finding.line}` : ""}</code>}
              <p>{finding.explanation}</p>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

export function summarizeWork({ tasks, nativeAgents, activity }: WorkSnapshot) {
  return {
    deliveries: pendingDeliveries(tasks),
    working: tasks.filter((task) => !task.discarded && isWorking(task.state)),
    natives: nativeAgents.filter((agent) => agent.state === "running"),
    activity,
  };
}

export function WorkDetails({ deliveries, working, natives, activity }: ReturnType<typeof summarizeWork>) {
  const t = useT();
  return (
    <div className="remote-work-list remote-reveal">
      {deliveries.map((delivery) => <DeliveryDetails key={delivery.task.id} {...delivery} />)}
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
  disabled: boolean;
  busy: boolean;
  run: RunAction;
  onShowTasks: () => void;
}

export function LiveStatus({ disabled, busy, run, onShowTasks }: LiveStatusProps) {
  const t = useT();
  const snapshot = useSnapshot();
  const rows = useTranscript();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const { principal, tasks, nativeAgents } = snapshot;
  const { activity } = snapshot;
  const work = useMemo(() => summarizeWork({ tasks, nativeAgents, activity }), [tasks, nativeAgents, activity]);
  const { deliveries, working, natives } = work;
  const active = working.length;
  const agents = active + natives.length;
  const pending = deliveries.length;
  const findings = deliveries.reduce((count, delivery) => count + delivery.findings.length, 0);
  const hasWork = agents + pending > 0;
  if (!principal.busy && !hasWork) return null;
  const label = principal.busy
    ? currentActivity(rows.filter((row) => row.actorId === principal.id), principal.state)
    : "";
  const counts = [
    findings > 0 ? `${t("remote.work.review")} · ${findings}` : pending > 0 && `${t("remote.work.deliveries")} · ${pending}`,
    agents > 0 && `${t("remote.subagents")} · ${agents}`,
  ].filter(Boolean).join("  ·  ");
  return (
    <div className="remote-work">
      <div className="remote-live">
        {pending ? <StatusDot tone="warning" label={t("remote.work.deliveries")} /> : <Spinner />}
        {hasWork ? (
          <>
            <button type="button" className="remote-work-summary" aria-expanded={expanded}
              aria-controls={panelId} onClick={() => setExpanded(!expanded)}>
              <span className="remote-counts truncate font-medium">{counts}</span>
              <span className="remote-compact-counts">
                {pending > 0 && <span>{findings ? t("remote.work.review") : t("remote.work.pending")} · {findings || pending}</span>}
                {agents > 0 && <span>{t("remote.work.agents")} · {agents}</span>}
              </span>
              {label && <span className="truncate text-sm text-muted">{label}</span>}
            </button>
            <IconButton size="sm" label={t("remote.orchestrator")} onClick={onShowTasks}>
              <Orchestrator />
            </IconButton>
          </>
        ) : <span className="min-w-0 flex-1 truncate" role="status">{label}</span>}
        {(principal.busy || active > 0) && (
          <Button type="button" size="sm" variant="danger" icon={<Square />} disabled={disabled || busy}
            onClick={() => void run(() => call("stopSessionWork"))}>
            {t("remote.stop")}
          </Button>
        )}
      </div>
      {hasWork && <div id={panelId} hidden={!expanded}>{expanded && <WorkDetails {...work} />}</div>}
    </div>
  );
}
