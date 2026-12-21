import { useState } from "react";
import { AlertDialog, Label, ProgressBar } from "@heroui/react";
import type { GoalStep } from "../../contracts/protocol";
import { call, useSnapshot } from "../host/store";
import { useT } from "../i18n";
import { Badge, Button, IconButton, Problem, type Tone } from "../design";
import { Check, Pause, Play, Trash2 } from "../design/icons";
import { useExclusiveAction } from "../host/exclusive-action";
import { Fold } from "./fold";

export function StepList({ steps }: { steps: GoalStep[] }) {
  const t = useT();
  const statuses = {
    pending: t("remote.stepPending"),
    in_progress: t("remote.stepRunning"),
    done: t("remote.stepDone"),
    blocked: t("remote.stepBlocked"),
  };
  return (
    <ol className="flex flex-col gap-2">
      {steps.map((step) => (
        <li key={step.id} className="remote-pre text-md">
          <span key={step.status} className="remote-step-state remote-reveal" data-state={step.status}>
            {step.status === "done" && <Check className="inline size-3" />} {statuses[step.status]} ·{" "}
          </span>
          {step.title}
          {step.note && <p className="text-sm text-muted">{step.note}</p>}
        </li>
      ))}
    </ol>
  );
}

export function GoalProgress({ steps, full, status }: {
  steps: GoalStep[];
  full?: boolean;
  status: string;
}) {
  const t = useT();
  const current = status === "active" ? steps.find((step) => step.status === "in_progress")
    : status === "blocked" ? steps.find((step) => step.status === "blocked") : undefined;
  const done = steps.filter((step) => step.status === "done").length;
  return (
    <>
      <ProgressBar value={done} maxValue={steps.length}>
        <Label>{t("remote.steps", { done, total: steps.length })}</Label>
        <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
      </ProgressBar>
      {!full && current && (
        <div className="remote-step-state remote-reveal truncate text-md" role="status"
          key={current.id} data-state={current.status} title={current.title}>
          {t(current.status === "blocked" ? "remote.stepBlocked" : "remote.stepRunning")} · {current.title}
        </div>
      )}
      {full && <StepList steps={steps} />}
    </>
  );
}

function RemoveGoal({ disabled, onConfirm }: { disabled: boolean; onConfirm: () => void }) {
  const t = useT();
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <IconButton size="sm" label={t("remote.goalRemove")} disabled={disabled} onClick={() => setOpen(true)}>
        <Trash2 />
      </IconButton>
      <AlertDialog.Backdrop isOpen={isOpen} onOpenChange={setOpen}>
        <AlertDialog.Container>
          <AlertDialog.Dialog className="remote-dialog">
            <AlertDialog.Header>
              <AlertDialog.Icon status="danger" />
              <AlertDialog.Heading>{t("remote.goalRemoveTitle")}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body>{t("remote.goalRemoveHint")}</AlertDialog.Body>
            <AlertDialog.Footer className="flex-col items-stretch min-[400px]:flex-row min-[400px]:items-center">
              <Button autoFocus variant="ghost" onClick={() => setOpen(false)}>{t("remote.cancel")}</Button>
              <Button variant="danger" disabled={disabled} onClick={() => {
                setOpen(false);
                onConfirm();
              }}>{t("remote.goalRemove")}</Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </>
  );
}

export function Goal({
  disabled,
  full,
}: {
  disabled: boolean;
  full?: boolean;
}) {
  const t = useT();
  const goal = useSnapshot((snapshot) => snapshot.goal);
  const { busy, error, run } = useExclusiveAction();
  const conversationId = useSnapshot((snapshot) => snapshot.conversation.id);
  if (!goal) return null;
  const tone: Tone = {
    active: "accent",
    paused: "neutral",
    complete: "success",
    blocked: "error",
  }[goal.status] as Tone;
  return (
    <div className={full ? "remote-inset" : "card remote-goal"}>
      <div className="remote-head">
        <Badge tone={tone}>{t("chat.goal")}</Badge>
        <span className="min-w-0 flex-1 truncate text-sm text-muted">
          {t(`chat.goal.${goal.status}`)} ·{" "}
          {goal.turns === 1 ? t("remote.turn") : t("remote.turns", { count: goal.turns })}
        </span>
        <RemoveGoal
          key={JSON.stringify([conversationId, goal.startedAt, goal.objective])}
          disabled={disabled || busy}
          onConfirm={() => void run(() => call("goalAction", { action: "remove" }))}
        />
      </div>
      <Fold text={goal.objective} />
      {!!goal.steps?.length && <GoalProgress steps={goal.steps} full={full} status={goal.status} />}
      {full && goal.evidence && (
        <Fold text={goal.evidence} className="text-md text-muted" />
      )}
      <Problem text={error} />
      {full && goal.status !== "complete" && (
        <Button
          size="sm"
          className="self-start"
          icon={goal.status === "active" ? <Pause /> : <Play />}
          disabled={disabled}
          loading={busy}
          onClick={() =>
            void run(() =>
              call("goalAction", {
                action: goal.status === "active" ? "pause" : "resume",
              }),
            )
          }
        >
          {t(
            goal.status === "active" ? "remote.goalPause" : "remote.goalResume",
          )}
        </Button>
      )}
    </div>
  );
}
