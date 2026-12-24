import { t } from "../../i18n/core";
import { cursorEffort, cursorEffortConfig } from "./cursor-models";
import type { ModelOption, SessionOptions } from "../../domain/types";
import type { RpcProcess } from "./rpc";
import { resolveSettings } from "./model-settings";
import {
  buildModelCatalog,
  configChoices,
  modelConfig,
  thoughtConfig,
} from "./acp-models";
import type { AcpSessionState } from "./acp-state";
import type { AcpAgent } from "./acp";
import { acpMessageKey } from "./acp-messages";
import { isNativeAcpEngine } from "../../domain/types";

const nameValuePairs = (record: Record<string, string> | undefined) =>
  Object.entries(record || {}).map(([name, value]) => ({ name, value }));

export function acpMcpServers(
  engine: AcpAgent["engine"],
  options: SessionOptions,
  init: any,
) {
  const servers: any[] = options.bridge
    ? [
        {
          name: "codebun",
          command: options.bridge.command,
          args: options.bridge.args,
          env: nameValuePairs(options.bridge.env),
        },
      ]
    : [];
  for (const [name, server] of Object.entries(options.mcp || {})) {
    if (server.type === "stdio")
      servers.push({
        name,
        command: server.command,
        args: server.args || [],
        env: nameValuePairs(server.env),
      });
    else {
      if (!init.agentCapabilities?.mcpCapabilities?.http)
        throw new Error(t(acpMessageKey(engine, "noMcpHttp")));
      servers.push({
        type: "http",
        name,
        url: server.url,
        headers: nameValuePairs(server.headers),
      });
    }
  }
  return servers;
}

function hasOnlyModelsAsModes(
  engine: AcpAgent["engine"],
  acpState: AcpSessionState,
  modes: any[],
) {
  return (
    engine === "cursor" &&
    !buildModelCatalog(acpState.configOptions, acpState.legacyModels).length &&
    modes.some((mode) => mode.id === "default" && mode.name === "auto") &&
    !modes.some((mode) => ["agent", "plan", "ask"].includes(mode.id))
  );
}

export async function discoverModels(
  agent: AcpAgent,
  acpState: AcpSessionState,
  modes: any[],
) {
  const modelsInModes = hasOnlyModelsAsModes(agent.engine, acpState, modes);
  const isCatalogEmpty = () =>
    !buildModelCatalog(acpState.configOptions, acpState.legacyModels).length;
  const listed = isCatalogEmpty() ? await agent.readModels?.() : undefined;
  if (modelsInModes) {
    acpState.legacyModels = modes.map((mode) => {
      const modelId = mode.id === "default" ? "auto" : mode.id;
      const details = listed?.models.find((model) => model.id === modelId);
      return {
        modelId,
        name: details?.name || mode.name || modelId,
        description: mode.description || details?.description,
      };
    });
  } else if (isCatalogEmpty()) {
    acpState.legacyModels = (listed?.models || []).map((model) => ({
      ...model,
      modelId: model.id,
    }));
  }
  return { modelsInModes, listed };
}

export function acpSessionRequest(
  agent: AcpAgent,
  options: SessionOptions,
  capabilities: { sessionCapabilities?: { resume?: object; additionalDirectories?: object } } | undefined,
  resume: boolean,
) {
  const support = capabilities?.sessionCapabilities;
  const supportsSessionOptions = agent.engine === "opencode" || isNativeAcpEngine(agent.engine);
  const useResume = supportsSessionOptions && support?.resume;
  const additionalDirectories = options.roots.filter(root => root !== options.cwd);
  const directories = supportsSessionOptions && support?.additionalDirectories
    ? { additionalDirectories }
    : (agent.multiRoot ?? true) && options.roots.length > 1 ? { roots: options.roots } : {};
  return {
    method: resume ? useResume ? "session/resume" : "session/load" : "session/new",
    params: { cwd: options.cwd, ...directories, ...(resume ? { sessionId: options.resume } : {}) },
  };
}

export async function configureOpenCodeMode(rpc: RpcProcess, state: AcpSessionState, options: SessionOptions) {
  const mode = state.configOptions.find(option => option.category === "mode" || option.id === "mode");
  if (!mode) return;
  const wanted = options.readOnly || options.mode === "plan" ? "plan" : "build";
  const choices = configChoices(mode);
  if (!choices.some(choice => choice.value === wanted))
    throw new Error(t(wanted === "plan" ? "acp.noPlanMode" : "opencode.noBuild"));
  if (mode.currentValue !== wanted) {
    await configSetter(rpc, state)(mode.id, wanted);
    if (!state.configOptions.some(option => option.id === mode.id && option.currentValue === wanted))
      throw new Error(t(wanted === "plan" ? "acp.noPlanMode" : "opencode.noBuild"));
  }
  return { hasPlan: choices.some(choice => choice.value === "plan") };
}

export async function selectMode(
  rpc: RpcProcess,
  agent: AcpAgent,
  options: SessionOptions,
  sessionId: string,
  modes: any[],
  modelsInModes: boolean,
) {
  const wanted =
    options.mode === "plan" || (options.readOnly && isNativeAcpEngine(agent.engine)) ? "plan" : agent.defaultMode || "default";
  const target = !modelsInModes && modes.find((mode) => mode.id === wanted);
  if (target)
    await rpc.request("session/set_mode", { sessionId, modeId: target.id });
  else if (wanted === "plan")
    throw new Error(t(acpMessageKey(agent.engine, "noPlanMode")));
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

export async function selectModel(
  rpc: RpcProcess,
  agent: AcpAgent,
  requested: string | undefined,
  acpState: AcpSessionState,
  init: any,
) {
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
  rpc: RpcProcess,
  engine: AcpAgent["engine"],
  options: SessionOptions,
  acpState: AcpSessionState,
  model: ModelOption | undefined,
) {
  const settings = resolveSettings(model, options);
  if (settings.effort) {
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
