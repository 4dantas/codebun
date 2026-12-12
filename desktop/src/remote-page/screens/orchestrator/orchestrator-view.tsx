import { Card } from "@heroui/react";
import type { NativeAgent, Snapshot, Task } from "../../../contracts/protocol";
import { call, useSnapshot } from "../../host/store";
import { useT } from "../../i18n";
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

function PrincipalCard({
  snapshot,
  disabled,
}: {
  snapshot: Snapshot;
  disabled: boolean;
}) {
  const t = useT();
  const { engine, busy } = snapshot.principal;
  const state = busy ? "running" : snapshot.sessionState === "failed" ? "failed" : "idle";
  return (
    <Card>
      <Card.Header className="remote-head">
        <Tile>
          <EngineMark engine={engine} size={18} />
        </Tile>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">{agentName(engine)}</Card.Title>
          <Card.Description className="truncate">
            {t("orchestrator.principal")}
          </Card.Description>
        </div>
        <Badge tone={stateTone[state] ?? "neutral"}>
          {t(`orchestrator.state.${state}`)}
        </Badge>
      </Card.Header>
      <Card.Content className="gap-3">
        <p className="remote-pre text-md text-muted">{snapshot.notice}</p>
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
          {task.name && (
            <Card.Description className="truncate">
              {agentName(task.engine)}
            </Card.Description>
          )}
        </div>
        <Badge tone={stateTone[task.state] ?? "neutral"}>
          {t(`orchestrator.state.${task.state}`)}
        </Badge>
      </Card.Header>
      <Card.Content className="gap-3">
        <Fold text={task.prompt} className="text-md" />
        {active && activityTitle !== undefined && (
          <p className="remote-now">
            <StatusDot tone="accent" pulse />
            <span className="truncate">{activityTitle}</span>
          </p>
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
      {snapshot.tasks.map((task) => (
        <TaskCard
          key={task.id}
          task={task}
          activityTitle={snapshot.activity[task.id]?.title}
          disabled={disabled}
          busy={busy}
          onStop={() => void run(() => call("taskStop", { id: task.id }))}
        />
      ))}
      {snapshot.nativeAgents.map((agent) => (
        <NativeAgentCard key={`${agent.actorId}:${agent.id}`} agent={agent} />
      ))}
    </div>
  );
}
