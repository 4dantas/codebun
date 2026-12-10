import { call, useSnapshot } from "../host/store";
import { useT } from "../i18n";
import { Badge, Button, IconButton, Problem, type Tone } from "../design";
import { Pause, Play, Trash2 } from "../design/icons";
import { useExclusiveAction } from "../host/exclusive-action";
import { Fold } from "./fold";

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
          {t("remote.turns", { count: goal.turns })}
        </span>
        <IconButton
          size="sm"
          label={t("remote.goalRemove")}
          disabled={disabled || busy}
          onClick={() => void run(() => call("goalAction", { action: "remove" }))}
        >
          <Trash2 />
        </IconButton>
      </div>
      <Fold text={goal.objective} />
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
