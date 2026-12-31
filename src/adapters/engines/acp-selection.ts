import { t } from "../../i18n/core";
import type { ModelOption, SessionOptions } from "../../domain/types";
import { isNativeAcpEngine } from "../../domain/types";
import { cursorEffort, cursorEffortConfig } from "./cursor-models";
import type { RpcProcess } from "./rpc";
import { resolveSettings } from "./model-settings";
import { configChoices, modelConfig, thoughtConfig } from "./acp-models";
import type { AcpSessionState } from "./acp-state";
import type { AcpAgent } from "./acp";
import { acpMessageKey } from "./acp-messages";

export interface AcpConnection {
  rpc: RpcProcess;
  agent: AcpAgent;
  options: SessionOptions;
  acpState: AcpSessionState;
}

export function configSetter(rpc: RpcProcess, acpState: AcpSessionState) {
  return async (configId: string, value: string) => {
    const changed = await rpc.request("session/set_config_option", {
      sessionId: acpState.id,
      configId,
      value,
    });
    if (changed.configOptions) acpState.configOptions = changed.configOptions;
  };
}

export async function configureOpenCodeMode({
  rpc,
  options,
  acpState,
}: AcpConnection) {
  const mode = acpState.configOptions.find(
    (option) => option.category === "mode" || option.id === "mode",
  );
  if (!mode) return;
  const wanted = options.readOnly || options.mode === "plan" ? "plan" : "build";
  const unavailable = () =>
    new Error(t(wanted === "plan" ? "acp.noPlanMode" : "opencode.noBuild"));
  const choices = configChoices(mode);
  if (!choices.some((choice) => choice.value === wanted)) throw unavailable();
  if (mode.currentValue !== wanted) {
    await configSetter(rpc, acpState)(mode.id, wanted);
    const isConfirmed = acpState.configOptions.some(
      (option) => option.id === mode.id && option.currentValue === wanted,
    );
    if (!isConfirmed) throw unavailable();
  }
  return { hasPlan: choices.some((choice) => choice.value === "plan") };
}

export async function selectMode(
  { rpc, agent, options, acpState }: AcpConnection,
  { modes, modelsInModes }: { modes: any[]; modelsInModes: boolean },
) {
  const wantsPlan =
    options.mode === "plan" ||
    (options.readOnly && isNativeAcpEngine(agent.engine));
  const wanted = wantsPlan ? "plan" : agent.defaultMode || "default";
  const target = !modelsInModes && modes.find((mode) => mode.id === wanted);
  if (target)
    await rpc.request("session/set_mode", {
      sessionId: acpState.id,
      modeId: target.id,
    });
  else if (wanted === "plan")
    throw new Error(t(acpMessageKey(agent.engine, "noPlanMode")));
}

export async function selectModel(
  { rpc, agent, options, acpState }: AcpConnection,
  init: any,
) {
  const requested = options.model;
  if (!requested) return;
  const model = modelConfig(acpState.configOptions);
  if (configChoices(model).some((choice) => choice.value === requested)) {
    if (model.currentValue !== requested)
      await configSetter(rpc, acpState)(model.id, requested);
  } else if (
    (!agent.modelFromCli || init.agentCapabilities?.dynamicModel) &&
    acpState.legacyModels.some((legacy) => legacy.modelId === requested)
  ) {
    await rpc.request("session/set_model", {
      sessionId: acpState.id,
      modelId: requested,
    });
  } else if (!agent.modelFromCli)
    throw new Error(t(acpMessageKey(agent.engine, "modelNotAnnounced")));
}

export async function applyEffort(
  { rpc, agent, options, acpState }: AcpConnection,
  model: ModelOption | undefined,
) {
  const settings = resolveSettings(model, options);
  if (settings.effort) {
    const { engine } = agent;
    const cursor = engine === "cursor";
    const config = cursor ? cursorEffortConfig : thoughtConfig;
    const thought = config(acpState.configOptions);
    if (!thought) throw new Error(t(acpMessageKey(engine, "noEffortConfig")));
    const value = cursor
      ? configChoices(thought).find(
          (choice) => cursorEffort(choice.value) === settings.effort,
        )?.value
      : settings.effort;
    if (!value) throw new Error(t("settings.effortNotAnnounced"));
    await configSetter(rpc, acpState)(thought.id, value);
    if (config(acpState.configOptions)?.currentValue !== value)
      throw new Error(t(acpMessageKey(engine, "effortUnconfirmed")));
  }
  return settings;
}
