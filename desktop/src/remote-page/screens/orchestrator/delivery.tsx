import { terminalStates } from "../../../../../src/domain/types";
import {
  formatClockTime,
  formatUsd,
} from "../../../../../src/presentation/format";
import { useState } from "react";
import type { Task, Snapshot } from "../../../contracts/protocol";
import { Badge, Button, IconButton, TasksArt } from "../../design";
import {
  Check,
  Clock,
  Gauge,
  History,
  Orchestrator,
  X,
} from "../../design/icons";
import { Tooltip } from "../../design/Tooltip";
import { i18n, useT } from "../../i18n";
import { Fold } from "../../conversation/fold";

export type Filter = "deliveries" | "pending" | undefined;

export function deliveryGroups(tasks: Task[]) {
  const latest = new Map<string, Task>();
  const reviewKey = (task: Task) =>
    JSON.stringify([
      task.conversationId,
      task.rootId,
      task.review?.reviewTarget,
    ]);
  for (const task of tasks) {
    if (!task.review) continue;
    const key = reviewKey(task);
    if (!latest.has(key) || latest.get(key)!.createdAt < task.createdAt)
      latest.set(key, task);
  }
  const pending = tasks.filter((task) => {
    if (task.discarded || task.escalatedTo) return false;
    if (task.review)
      return (
        latest.get(reviewKey(task)) === task &&
        (["failed", "unknown"].includes(task.state) ||
          task.review.findings.some((finding) =>
            ["open", "fixing"].includes(finding.state),
          ))
      );
    return (
      ["waiting", "unknown", "failed"].includes(task.state) ||
      task.outcome?.verdict === "failure" ||
      (terminalStates.includes(task.state) &&
        ["pending", "conflict"].includes(task.changeSet?.status ?? ""))
    );
  });
  const deliveries = tasks.filter(
    (task) =>
      !task.discarded &&
      !task.review &&
      task.state === "completed" &&
      !!(task.result || task.changeSet || task.outcome),
  );
  return { pending, deliveries };
}

const emptyLabels = {
  deliveries: "remote.noDeliveries",
  pending: "remote.caughtUp",
} as const;

export function DeliveryFilters({
  groups,
  filter,
  select,
}: {
  groups: ReturnType<typeof deliveryGroups>;
  filter: Filter;
  select: (filter: Filter) => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-2">
      {(["deliveries", "pending"] as const).map((key) => (
        <Button
          key={key}
          size="sm"
          variant={filter === key ? "primary" : "secondary"}
          aria-pressed={filter === key}
          onClick={() => select(filter === key ? undefined : key)}
          icon={key === "deliveries" ? <Check /> : <Clock />}
        >
          {key === "deliveries" ? t("remote.deliveries") : t("remote.pending")}{" "}
          · {groups[key].length}
        </Button>
      ))}
      {filter && !groups[filter].length && (
        <div className="flex w-full flex-col items-center gap-1 py-4 text-sm text-muted">
          <Tooltip content={t(emptyLabels[filter])}>
            <TasksArt />
          </Tooltip>
          {t(emptyLabels[filter])}
        </div>
      )}
    </div>
  );
}

export function ExecutionTarget({ machine }: { machine: string }) {
  const t = useT();
  return (
    <Tooltip content={t("remote.target") + " · " + machine}>
      <span className="flex max-w-full items-center gap-1 text-sm text-muted">
        <Orchestrator className="size-4 shrink-0" />
        <span className="truncate">{machine}</span>
      </span>
    </Tooltip>
  );
}

export function DeliveryDetails({ task }: { task: Task }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const checks = task.outcome?.checks ?? [];
  const passed = checks.filter((check) => check.passed).length;
  const machine =
    task.machineName ??
    task.executionTarget ??
    (!task.isolated && task.state !== "queued" && t("remote.local"));
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {machine && <ExecutionTarget machine={machine} />}
        {!!checks.length && (
          <Tooltip content={t("remote.checks")}>
            <Badge tone={passed === checks.length ? "success" : "error"}>
              {passed}/{checks.length}
            </Badge>
          </Tooltip>
        )}
        {!!task.history?.length && (
          <IconButton
            className="ml-auto"
            size="sm"
            label={t("remote.history")}
            aria-expanded={open}
            active={open}
            onClick={() => setOpen(!open)}
          >
            <History />
          </IconButton>
        )}
      </div>
      {open && (
        <ol className="remote-inset flex flex-col gap-2 text-sm text-muted">
          {task.history?.map((event, index) => (
            <li key={index} className="flex items-center gap-2">
              <time className="font-mono">
                {formatClockTime(event.at, i18n.locale)}
              </time>
              <span className="truncate">
                {t(`orchestrator.state.${event.state}`)} {event.target}
              </span>
              {event.bytes !== undefined && (
                <span className="ml-auto shrink-0">
                  {Math.ceil(event.bytes / 1024)} KiB
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {!!checks.length && (
        <ul className="flex flex-col gap-1 text-sm">
          {checks.map((check, index) => (
            <li key={index} className="flex min-w-0 items-center gap-2">
              {check.passed ? (
                <Check className="size-4 shrink-0 text-success" />
              ) : (
                <X className="size-4 shrink-0 text-error" />
              )}
              <Fold
                text={check.command}
                className="remote-pre min-w-0 font-mono"
              />
            </li>
          ))}
        </ul>
      )}
      {!!task.changeSet?.evidence?.length && (
        <Fold
          text={
            t("remote.evidence") + " · " + task.changeSet.evidence.join(", ")
          }
        />
      )}
    </>
  );
}

export function GoalLimits({ goal }: { goal: NonNullable<Snapshot["goal"]> }) {
  const t = useT();
  const budget = goal.budget;
  if (!budget) return null;
  const limits = [
    budget.maxTurns &&
      (goal.turns === 1
        ? t("remote.turn")
        : t("remote.turns", { count: goal.turns })) +
        " / " +
        budget.maxTurns,
    budget.maxAttempts &&
      t("remote.attempts") +
        " " +
        (goal.attempts ?? 0) +
        " / " +
        budget.maxAttempts,
    budget.maxMinutes && budget.maxMinutes + " min",
    budget.maxTokens && (goal.tokens ?? 0) + " / " + budget.maxTokens + " tok",
    budget.maxCostUsd &&
      formatUsd(goal.costUsd ?? 0, i18n.locale) +
        " / " +
        formatUsd(budget.maxCostUsd, i18n.locale),
    ...(goal.checks?.map(
      (check) => (check.passed ? "✓ " : "× ") + check.command,
    ) ?? []),
  ].filter(Boolean);
  if (!limits.length) return null;
  return (
    <div className="flex items-center gap-2 text-sm text-muted">
      <Tooltip content={t("remote.budget")}>
        <Gauge />
      </Tooltip>
      <Fold text={limits.join(" · ")} />
    </div>
  );
}
