import { isEngine } from "../../domain/types";
import { t } from "../../i18n/core";
import type { CommandInvocation } from "./commands";

export async function configureAgent(
  { core, argumentText, loadModal, runReportingErrors }: CommandInvocation,
): Promise<void> {
  if (argumentText) {
    if (!isEngine(argumentText)) throw new Error(t("cmd.chooseEngine"));
    await core.switch(argumentText);
    return;
  }
  await loadModal(t("cmd.agentTitle"), t("cmd.agentLoading"), async () => {
    const probes = await Promise.all(
      core.availableEngines().map((engine) => core.adapters[engine].probe()),
    );
    return {
      kind: "agent",
      selectedValue: core.conversation.engine,
      choices: probes.map((probe) => ({
        name: core.infrastructure.engineProfile(probe.engine).name,
        description:
          probe.error || [probe.auth, probe.version].filter(Boolean).join(" · "),
        value: probe.engine,
      })),
      choose: (value) => {
        if (!isEngine(value) || (value === core.conversation.engine && core.main.session)) return;
        runReportingErrors(() => core.switch(value));
      },
    };
  });
}

export async function configureMode(
  { core, argumentText, interfaceActions, runReportingErrors }: CommandInvocation,
): Promise<void> {
  const mode = argumentText.toLowerCase() === "code" ? "auto" : argumentText.toLowerCase();
  if (mode) {
    if (!["goal", "plan", "auto"].includes(mode))
      throw new Error(t("cmd.modeUsage"));
    await core.configure({ mode: mode as "goal" | "plan" | "auto" });
    return;
  }
  interfaceActions.modal({
    title: t("cmd.modeTitle"),
    selectedValue:
      core.conversation.mode === "code" ? "auto" : core.conversation.mode,
    choices: [
      {
        name: "Goal",
        value: "goal",
        description: t("cmd.modeGoal"),
      },
      {
        name: "Plan",
        value: "plan",
        description: t("cmd.modePlan"),
      },
      {
        name: "Auto",
        value: "auto",
        description: t("cmd.modeAuto"),
      },
    ],
    choose: (value) => {
      const current =
        core.conversation.mode === "code" ? "auto" : core.conversation.mode;
      if (value === current) return;
      runReportingErrors(() => core.configure({ mode: value as "goal" | "plan" | "auto" }));
    },
  });
}
