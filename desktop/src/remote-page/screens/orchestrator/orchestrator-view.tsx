import { useState } from "react";
import {
  DeliveryDetails,
  DeliveryFilters,
  ExecutionTarget,
  GoalLimits,
  deliveryGroups,
  type Filter,
} from "./delivery";
import { Card } from "@heroui/react";
import type { NativeAgent, Snapshot, Task } from "../../../contracts/protocol";
import { call, useSnapshot } from "../../host/store";
import {
  formatCompactNumber,
  formatUsd,
} from "../../../../../src/presentation/format";
import { formatEffort } from "../../design/effort";
import { i18n, useT } from "../../i18n";
import {
  Badge,
  Button,
  EmptyState,
  EngineMark,
  Problem,
  StatusDot,
  TasksArt,
  Tile,
  agentName,
} from "../../design";
import { Square } from "../../design/icons";
import { isWorking, stateTone } from "../../host/task-status";
import { useExclusiveAction } from "../../host/exclusive-action";
import { Goal } from "../../conversation/goal";
import { Fold } from "../../conversation/fold";

function ActorUsage({ actorId }: { actorId: string }) {
  const t = useT();
  const usage = useSnapshot((snapshot) => snapshot.usage[actorId]);
  if (!usage) return null;
  const measurements = [
    usage.inputTokens !== undefined &&
      t("remote.reply.inputTokens", {
        count: formatCompactNumber(usage.inputTokens, i18n.locale),
      }),
    usage.outputTokens !== undefined &&
      t("remote.reply.outputTokens", {
        count: formatCompactNumber(usage.outputTokens, i18n.locale),
      }),
    usage.costUsd !== undefined && formatUsd(usage.costUsd, i18n.locale),
  ].filter(Boolean);
  if (!measurements.length) return null;
  if (usage.estimated) measurements.push(t("remote.reply.estimated"));
  return (
    <p className="font-mono text-sm text-muted">{measurements.join(" · ")}</p>
  );
}

function ActorDetails({
  label,
  model,
  effort,
}: {
  label?: string;
  model?: string;
  effort?: string;
}) {
  const t = useT();
  const details = [label, model, effort && formatEffort(effort, t)]
    .filter(Boolean)
    .join(" · ");
  if (!details) return null;
  return <Card.Description className="remote-pre">{details}</Card.Description>;
}

function PrincipalCard({
  snapshot,
  disabled,
}: {
  snapshot: Snapshot;
  disabled: boolean;
}) {
  const t = useT();
  const { engine, busy } = snapshot.principal;
  const state = busy
    ? "running"
    : snapshot.sessionState === "failed"
      ? "failed"
      : "idle";
  return (
    <Card>
      <Card.Header className="remote-head">
        <Tile>
          <EngineMark engine={engine} size={18} />
        </Tile>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">{agentName(engine)}</Card.Title>
          <ActorDetails
            label={t("orchestrator.principal")}
            model={snapshot.principal.model ?? snapshot.model?.name}
            effort={snapshot.principal.effort}
          />
        </div>
        <Badge tone={stateTone[state] ?? "neutral"}>
          {t(`orchestrator.state.${state}`)}
        </Badge>
      </Card.Header>
      <Card.Content className="gap-3">
        <p className="remote-pre text-md text-muted">{snapshot.notice}</p>
        {snapshot.principal.machineName && (
          <ExecutionTarget machine={snapshot.principal.machineName} />
        )}
        <ActorUsage actorId={snapshot.principal.id} />
        {snapshot.goal && <GoalLimits goal={snapshot.goal} />}
        <Goal disabled={disabled} full />
        {snapshot.plan && (
          <div className="remote-inset">
            <p className="text-sm text-muted">{t("orchestrator.work.plan")}</p>
            <Fold text={snapshot.plan} className="text-md" />
          </div>
        )}
      </Card.Content>
    </Card>
  );
}

function TaskCard({
  task,
  activityTitle,
  disabled,
  busy,
  onStop,
}: {
  task: Task;
  activityTitle?: string;
  disabled: boolean;
  busy: boolean;
  onStop: () => void;
}) {
  const t = useT();
  const active = isWorking(task.state);
  return (
    <Card>
      <Card.Header className="remote-head">
        <Tile>
          <EngineMark engine={task.engine} size={18} />
        </Tile>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">
            {task.name ?? agentName(task.engine)}
          </Card.Title>
          <ActorDetails
            label={task.name ? agentName(task.engine) : undefined}
            model={task.model}
            effort={task.effort}
          />
        </div>
        <Badge tone={stateTone[task.state] ?? "neutral"}>
          {t(`orchestrator.state.${task.state}`)}
        </Badge>
      </Card.Header>
      <Card.Content className="gap-3">
        <DeliveryDetails task={task} />
        <Fold text={task.prompt} className="text-md" />
        {active && activityTitle !== undefined && (
          <p className="remote-now">
            <StatusDot tone="accent" pulse />
            <span className="truncate">{activityTitle}</span>
          </p>
        )}
        <ActorUsage actorId={task.id} />
        {task.error && task.error !== task.result && (
          <p className="remote-pre text-md text-error">{task.error}</p>
        )}
        {task.result && (
          <div className="remote-inset">
            <Fold text={task.result} className="text-md" />
          </div>
        )}
      </Card.Content>
      {active && (
        <Card.Footer>
          <Button
            size="sm"
            variant="danger"
            icon={<Square />}
            disabled={disabled}
            loading={busy}
            onClick={onStop}
          >
            {t("remote.stop")}
          </Button>
        </Card.Footer>
      )}
    </Card>
  );
}

function NativeAgentCard({ agent }: { agent: NativeAgent }) {
  const t = useT();
  return (
    <Card>
      <Card.Header className="remote-head">
        <Tile>
          <EngineMark engine={agent.engine} size={18} />
        </Tile>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">
            {agent.name ?? agentName(agent.engine)}
          </Card.Title>
          <Card.Description className="truncate">
            {agent.title}
          </Card.Description>
        </div>
        <Badge tone={stateTone[agent.state] ?? "neutral"}>
          {t(`orchestrator.native.state.${agent.state}`)}
        </Badge>
      </Card.Header>
      {agent.detail && (
        <p className="remote-pre text-md text-muted">{agent.detail}</p>
      )}
    </Card>
  );
}

export function Orchestrator({ disabled }: { disabled: boolean }) {
  const t = useT();
  const snapshot = useSnapshot();
  const [filter, setFilter] = useState<Filter>();
  const groups = deliveryGroups(snapshot.tasks);
  const visible =
    filter && snapshot.tasks.length ? groups[filter] : snapshot.tasks;
  const { busy, error, run } = useExclusiveAction();
  return (
    <div className="remote-scroll">
      <Problem text={error} />
      <PrincipalCard snapshot={snapshot} disabled={disabled} />
      {!snapshot.tasks.length && !snapshot.nativeAgents.length && (
        <EmptyState
          compact
          className="remote-empty"
          illustration={<TasksArt />}
          title={t("remote.tasksEmpty")}
        />
      )}
      {!!snapshot.tasks.length && (
        <DeliveryFilters groups={groups} filter={filter} select={setFilter} />
      )}
      {visible.map((task) => (
        <TaskCard
          key={task.id}
          task={task}
          activityTitle={snapshot.activity[task.id]?.title}
          disabled={disabled}
          busy={busy}
          onStop={() => void run(() => call("taskStop", { id: task.id }))}
        />
      ))}
      {(!filter || !snapshot.tasks.length) &&
        snapshot.nativeAgents.map((agent) => (
          <NativeAgentCard key={`${agent.actorId}:${agent.id}`} agent={agent} />
        ))}
    </div>
  );
}
