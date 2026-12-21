import { useId, useState } from "react";
import { Disclosure } from "@heroui/react";
import { useT } from "../i18n";
import { Badge, Button, StatusDot, type Tone } from "../design";
import {
  formatStepDuration,
  summarizeActivity,
  type ActivityState,
  type ActivityStep,
  type ActivitySummary,
} from "./activity-steps";
import "./activity.css";

const RECENT_STEP_COUNT = 3;

const stateTones: Record<ActivityState, Tone> = {
  running: "accent",
  done: "success",
  failed: "error",
  cancelled: "neutral",
  unfinished: "warning",
};

function useStateLabel() {
  const t = useT();
  const labels: Record<ActivityState, string> = {
    running: t("remote.activity.running"),
    done: t("remote.activity.done"),
    failed: t("remote.activity.failed"),
    cancelled: t("remote.activity.cancelled"),
    unfinished: t("remote.activity.unfinished"),
  };
  return (state: ActivityState) => labels[state];
}

function groupState(summary: ActivitySummary): ActivityState {
  if (summary.running) return "running";
  if (summary.failed) return "failed";
  if (summary.unfinished) return "unfinished";
  if (summary.done) return "done";
  return "cancelled";
}

function StepDetail({ step }: { step: ActivityStep }) {
  const t = useT();
  const [open, setOpen] = useState(step.state === "running" && !!step.detail);
  const isError = step.state === "failed";
  const detailId = useId();
  return (
    <div className="remote-activity-extra" data-error={isError || undefined}>
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
      >
        {isError
          ? t(open ? "remote.activity.errorHide" : "remote.activity.errorShow")
          : t(open ? "remote.activity.detailHide" : "remote.activity.detailShow")}
      </Button>
      {open && (
        <div id={detailId} className="remote-reveal">
          {step.location && <code className="remote-activity-location">{step.location}</code>}
          {step.detail && <pre className="remote-activity-detail">{step.detail}</pre>}
        </div>
      )}
    </div>
  );
}

function StepRow({ step }: { step: ActivityStep }) {
  const t = useT();
  const stateLabel = useStateLabel();
  return (
    <li className="remote-activity-step" data-state={step.state}>
      <div className="remote-activity-line">
        <StatusDot
          tone={stateTones[step.state]}
          pulse={step.state === "running"}
          label={stateLabel(step.state)}
        />
        <span key={step.state} className="remote-activity-label remote-reveal">{step.label}</span>
        {step.repeatCount > 1 && (
          <span
            className="remote-activity-meta"
            role="img"
            aria-label={t("remote.activity.repeat", { count: step.repeatCount })}
          >
            ×{step.repeatCount}
          </span>
        )}
        {step.durationMs !== undefined && (
          <span className="remote-activity-meta">{formatStepDuration(step.durationMs)}</span>
        )}
      </div>
      {(step.detail || step.location) && <StepDetail key={step.state} step={step} />}
    </li>
  );
}

function GroupHeading({ summary }: { summary: ActivitySummary }) {
  const t = useT();
  const stateLabel = useStateLabel();
  const state = groupState(summary);
  return (
    <>
      <StatusDot tone={stateTones[state]} pulse={state === "running"} label={stateLabel(state)} />
      <span className="remote-activity-title">
        {summary.running > 0
          ? t("remote.activity.progress", { done: summary.done, total: summary.total })
          : summary.total === 1
            ? t("remote.activity.single")
            : t("remote.activity.count", { count: summary.total })}
      </span>
      {summary.failed > 0 && (
        <Badge tone="error">{t("remote.activity.failures", { count: summary.failed })}</Badge>
      )}
      {summary.durationMs !== undefined && !summary.running && (
        <span className="remote-activity-meta">{formatStepDuration(summary.durationMs)}</span>
      )}
    </>
  );
}

function ShowAllStepsToggle({
  showsAll,
  stepCount,
  onToggle,
}: {
  showsAll: boolean;
  stepCount: number;
  onToggle: () => void;
}) {
  const t = useT();
  return (
    <Button
      variant="ghost"
      size="sm"
      className="remote-activity-more"
      aria-expanded={showsAll}
      onClick={onToggle}
    >
      {showsAll
        ? t("remote.activity.showRecent")
        : t("remote.activity.showAll", { count: stepCount })}
    </Button>
  );
}

export function ActivityGroup({ steps }: { steps: ActivityStep[] }) {
  const t = useT();
  const summary = summarizeActivity(steps);
  const [chosenExpanded, setChosenExpanded] = useState<boolean>();
  const [showsAll, setShowsAll] = useState(false);
  const recentSteps = steps.filter(
    (step, index) =>
      step.state === "failed" ||
      step.state === "running" ||
      index >= steps.length - RECENT_STEP_COUNT,
  );
  const canTrim = recentSteps.length < steps.length;
  const visibleSteps = showsAll ? steps : recentSteps;
  return (
    <Disclosure
      className="remote-activity"
      isExpanded={chosenExpanded ?? (summary.running > 0 || summary.failed > 0)}
      onExpandedChange={setChosenExpanded}
      data-failed={summary.failed > 0 || undefined}
    >
      <Disclosure.Heading>
        <Disclosure.Trigger className="remote-activity-trigger">
          <GroupHeading summary={summary} />
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="remote-activity-body">
          {canTrim && (
            <ShowAllStepsToggle
              showsAll={showsAll}
              stepCount={steps.length}
              onToggle={() => setShowsAll(!showsAll)}
            />
          )}
          <ol className="remote-activity-steps" aria-label={t("remote.activity")}>
            {visibleSteps.map((step) => (
              <StepRow key={step.id} step={step} />
            ))}
          </ol>
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}
