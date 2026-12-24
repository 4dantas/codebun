import { CODEBUN_VERSION } from "../../domain/version";
import { usageResult } from "./usage";
import { sessionEnvironment } from "./session-environment";
import {
  cursorPickerCapabilities,
  cursorEffort,
  cursorEffortConfig,
  cursorEffortSettings,
  listCursorModelOptions,
  largestCursorContext,
} from "./cursor-models";
import { t } from "../../i18n/core";
import { nativeAuthenticationError } from "./native-authentication";
import { isKimiSubscriptionDenied } from "../../application/authentication";
import { agentManifest } from "./manifest";
import { withTimeout } from "./model-settings";
import { RpcProcess, OutcomeUnknownError } from "./rpc";
import { buildModelCatalog, modelConfig, thoughtConfig } from "./acp-models";
import { AcpSessionState } from "./acp-state";
import { acpRequestHandler } from "./acp-requests";
import { canAskAntigravityQuestions } from "./acp-questions";
import { acpUpdateListener } from "./acp-updates";
import { isNativeAcpEngine } from "../../domain/types";
import {
  acpMcpServers,
  acpSessionRequest,
  configureOpenCodeMode,
  configSetter,
  applyEffort,
  discoverModels,
  selectMode,
  selectModel,
} from "./acp-setup";
import type {
  SessionOptions,
  EventSink,
  NativeResource,
  NativeSession,
  TurnResult,
  ModelOption,
  AgentUsage,
  EngineId,
} from "../../domain/types";

export interface AcpAgent {
  engine: EngineId;
  executable: string;
  args: string[];
  env?: Record<string, string>;
  authenticate?: string;
  defaultMode?: string;
  modelFromCli?: boolean;
  multiRoot?: boolean;
  readModels?: () => Promise<{
    models: ModelOption[];
    selectedModel?: string;
  }>;
  readUsage?: () => Promise<AgentUsage>;
}

function inspectAcp(
  acpState: AcpSessionState,
  agentName: string,
  kind: NativeResource["kind"],
): NativeResource[] {
  const origin = `${agentName} ACP`;
  if (kind === "mcp")
    return acpState.mcpServers.map((server) => ({
      kind,
      name: server.name,
      origin,
      status: server.type === "http" ? server.url : server.command,
    }));
  if (kind === "agent")
    return acpState.agents.map((agent) => ({
      kind,
      name: String(agent.name || agent.id),
      origin,
      status: String(
        agent.description || agent.status || t("adapter.commandAnnounced"),
      ),
    }));
  if (kind === "command")
    return acpState.commands.map((command) => ({
      kind,
      name: command.name,
      origin,
      status: t("adapter.commandAnnounced"),
      command: `/${command.name}`,
    }));
  return [];
}

function acpAccessError(error: unknown, engine: EngineId) {
  if (isKimiSubscriptionDenied(error, engine))
    return new Error(t("auth.kimiSubscriptionDenied"));
  return nativeAuthenticationError(error, engine);
}

function acpTurns(
  rpc: RpcProcess,
  engine: AcpAgent["engine"],
  agentName: string,
  instructions: string | undefined,
  acpState: AcpSessionState,
) {
  let active: Promise<TurnResult> | undefined;
  let areInstructionsPending = true;
  return {
    async turn(prompt: string) {
      if (active)
        throw new Error(t("adapter.turnRunning", { name: agentName }));
      acpState.text = "";
      acpState.toolCalls.clear();
      const isCommand = prompt.startsWith("/");
      const content =
        areInstructionsPending && !isCommand
          ? instructions + "\n\n" + prompt
          : prompt;
      if (!isCommand) areInstructionsPending = false;
      active = rpc
        .request(
          "session/prompt",
          { sessionId: acpState.id, prompt: [{ type: "text", text: content }] },
          0,
        )
        .then((response) => ({
          text: acpState.text,
          status:
            response.stopReason === "cancelled"
              ? ("cancelled" as const)
              : ("completed" as const),
        }))
        .catch((error) => {
          throw (
            ((engine === "cursor" || engine === "opencode" || isNativeAcpEngine(engine)) &&
              acpAccessError(error, engine)) || error
          );
        })
        .finally(() => {
          active = undefined;
        });
      return active;
    },
    async interrupt() {
      if (!active) return;
      const interrupted = active;
      rpc.notify("session/cancel", { sessionId: acpState.id });
      await withTimeout(
        interrupted,
        15000,
        () =>
          new OutcomeUnknownError(
            t("adapter.cancelUnconfirmed", { name: agentName }),
          ),
      );
    },
  };
}

function currentModelReader(
  agent: AcpAgent,
  options: SessionOptions,
  acpState: AcpSessionState,
  session: any,
  discovered: Awaited<ReturnType<typeof discoverModels>>,
) {
  const modelFromCli = () => {
    if (session.models?.currentModelId) return session.models.currentModelId;
    const mode = discovered.modelsInModes && acpState.currentModeId;
    if (mode) return mode === "default" ? "auto" : mode;
    return options.model || discovered.listed?.selectedModel;
  };
  return (): string | undefined =>
    modelConfig(acpState.configOptions)?.currentValue ||
    (agent.modelFromCli
      ? modelFromCli()
      : options.model || session.models?.currentModelId);
}

function sessionUsage(agent: AcpAgent, state: AcpSessionState) {
  if (!isNativeAcpEngine(agent.engine)) return agent.readUsage;
  return async (): Promise<AgentUsage> => {
    const source = agentManifest(agent.engine).name + " · ACP";
    const session = state.contextUsage;
    const used = session?.contextTokens;
    const size = session?.contextWindow;
    if (used === undefined || !Number.isFinite(used) || used < 0 || !size || !Number.isFinite(size) || size < 0)
      return usageResult(agent.engine, [], source);
    const summary = t("usage.acpContext", { used: String(used), size: String(size) });
    return { ...usageResult(agent.engine, [], source, summary), status: "available", session };
  };
}

async function startAcpSession(
  rpc: RpcProcess,
  agent: AcpAgent,
  options: SessionOptions,
  acpState: AcpSessionState,
): Promise<NativeSession> {
  const name = agentManifest(agent.engine).name;
  const init = await rpc.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "codebun", version: CODEBUN_VERSION },
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
      ...(agent.engine === "antigravity" && canAskAntigravityQuestions(options)
        ? { elicitation: { form: {} } }
        : {}),
      ...(agent.engine === "cursor" ? cursorPickerCapabilities : {}),
    },
  });
  if (agent.authenticate)
    await rpc.request("authenticate", { methodId: agent.authenticate });
  acpState.mcpServers = acpMcpServers(agent.engine, options, init);
  const resume = !!options.resume && !!init.agentCapabilities?.loadSession;
  const request = acpSessionRequest(agent, options, init.agentCapabilities, resume);
  const session = await rpc.request(request.method, { ...request.params, mcpServers: acpState.mcpServers });
  acpState.id = resume ? options.resume! : session.sessionId;
  acpState.configOptions = session.configOptions || [];
  acpState.legacyModels = session.models?.availableModels || [];
  acpState.agents = [
    ...(init.agentCapabilities?.agents || []),
    ...(session.agents || []),
  ];
  const modes: any[] = session.modes?.availableModes || [];
  acpState.currentModeId = session.modes?.currentModeId;
  const discovered = await discoverModels(agent, acpState, modes);
  const configuredMode = agent.engine === "opencode" && await configureOpenCodeMode(rpc, acpState, options);
  if (!configuredMode) await selectMode(
    rpc,
    agent,
    options,
    acpState.id,
    modes,
    discovered.modelsInModes,
  );
  await selectModel(rpc, agent, options.model, acpState, init);
  const currentModel = currentModelReader(
    agent,
    options,
    acpState,
    session,
    discovered,
  );
  const cursor = agent.engine === "cursor";
  if (cursor) {
    const context = acpState.configOptions.find(
      (option) => option.id === "context" && option.type === "select",
    );
    const largest = largestCursorContext(context);
    if (largest && largest !== context.currentValue) {
      await configSetter(rpc, acpState)(context.id, largest);
      if (
        acpState.configOptions.find((option) => option.id === context.id)
          ?.currentValue !== largest
      )
        throw new Error(t("cursor.contextUnconfirmed"));
    }
  }
  const cursorModels =
    cursor && modelConfig(acpState.configOptions)
      ? await listCursorModelOptions(rpc).catch(() => [])
      : [];
  const catalog = () => {
    const models = buildModelCatalog(
      acpState.configOptions,
      acpState.legacyModels,
      currentModel(),
    );
    if (!cursor || !modelConfig(acpState.configOptions)) return models;
    return models.map((model) => {
      if (model.id === currentModel())
        return { ...model, ...cursorEffortSettings(acpState.configOptions) };
      const details = cursorModels.find((entry) => entry.id === model.id);
      return details ? { ...model, ...details } : model;
    });
  };
  const settings = await applyEffort(
    rpc,
    agent.engine,
    options,
    acpState,
    catalog().find((model) => model.id === currentModel()),
  );
  return {
    id: acpState.id,
    engine: agent.engine,
    capabilities: {
      resume: !!init.agentCapabilities?.loadSession,
      multiRoot: agent.multiRoot ?? true,
      mcp: true,
      plan: configuredMode ? configuredMode.hasPlan : modes.some((mode) => mode.id === "plan"),
      nativeSubagents: acpState.agents.length > 0,
      get models() {
        return catalog().map((model) => model.id);
      },
      get modelOptions() {
        return catalog();
      },
      get selectedModel() {
        return currentModel();
      },
      get effort() {
        if (cursor) {
          const effort = cursorEffortConfig(acpState.configOptions);
          return effort && cursorEffort(effort.currentValue);
        }
        return thoughtConfig(acpState.configOptions)?.currentValue;
      },
      ultracode: settings.ultracode,
    },
    readUsage: sessionUsage(agent, acpState),
    ...(init.agentCapabilities?.steer
      ? {
          async steer(prompt: string) {
            await rpc.request("session/steer", {
              sessionId: acpState.id,
              prompt: [{ type: "text", text: prompt }],
            });
          },
        }
      : {}),
    async inspect(kind) {
      return inspectAcp(acpState, name, kind);
    },
    ...acpTurns(rpc, agent.engine, name, options.instructions, acpState),
    async close() {
      await rpc.close();
    },
  };
}

export async function openAcpSession(
  agent: AcpAgent,
  options: SessionOptions,
  sink: EventSink,
): Promise<NativeSession> {
  const name = agentManifest(agent.engine).name;
  const rpc = new RpcProcess(agent.executable, agent.args, options.cwd, await sessionEnvironment(options, {
    ...process.env,
    ...agent.env,
  }));
  const acpState = new AcpSessionState();
  rpc.handler = acpRequestHandler(agent.engine, name, options, sink, acpState);
  rpc.on("notification", acpUpdateListener(name, sink, acpState));
  try {
    return await startAcpSession(rpc, agent, options, acpState);
  } catch (error) {
    const accessError = acpAccessError(error, agent.engine);
    if (accessError) {
      await rpc.close().catch(() => {});
      throw accessError;
    }
    await rpc.close();
    throw error;
  }
}
