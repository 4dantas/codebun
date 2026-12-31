import { t } from "../../i18n/core";
import type { SessionOptions } from "../../domain/types";
import { buildModelCatalog } from "./acp-models";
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
