import { Card } from "@heroui/react";
import type { PlanProposal, Snapshot } from "../../contracts/protocol";
import { call } from "../host/store";
import { useT } from "../i18n";
import { Badge, Button, Problem } from "../design";
import { useExclusiveAction } from "../host/exclusive-action";
import { StepList } from "./goal";
import { Rich } from "./rich";

export function pendingPlan(snapshot: Snapshot) {
  return snapshot.conversation.mode === "plan" ? (snapshot.planProposal ?? undefined) : undefined;
}

export function PendingPlan({ proposal, disabled }: { proposal: PlanProposal; disabled: boolean }) {
  const t = useT();
  const { busy, error, run } = useExclusiveAction();
  const isGoalRecommended = proposal.recommendedMode === "goal";
  const decide = (mode: "auto" | "goal" | "stay") =>
    void run(() => call("planDecision", { proposalId: proposal.id, mode }));
  return (
    <Card className="remote-ask" role="group" aria-label={t("remote.plan.ready")}>
      <Card.Header className="items-start gap-2">
        <Badge tone="warning">{t("remote.plan.ready")}</Badge>
        {proposal.goalObjective && <Card.Title>{proposal.goalObjective}</Card.Title>}
      </Card.Header>
      <Card.Content className="gap-3">
        <Rich text={proposal.summary} />
        {!!proposal.steps?.length && <StepList steps={proposal.steps} />}
        <p className="text-muted">
          {t(isGoalRecommended ? "remote.plan.recommendedGoal" : "remote.plan.recommendedAuto")}
        </p>
      </Card.Content>
      <Problem text={error} />
      <Card.Footer className="flex-col gap-2">
        <Button
          className="w-full"
          variant={isGoalRecommended ? undefined : "primary"}
          disabled={disabled || busy}
          onClick={() => decide("auto")}
        >
          {t("remote.plan.approveAuto")}
        </Button>
        <Button
          className="w-full"
          variant={isGoalRecommended ? "primary" : undefined}
          disabled={disabled || busy}
          onClick={() => decide("goal")}
        >
          {t("remote.plan.approveGoal")}
        </Button>
        <Button className="w-full" disabled={disabled || busy} onClick={() => decide("stay")}>
          {t("remote.plan.keepPlanning")}
        </Button>
      </Card.Footer>
    </Card>
  );
}
