import { CODEBUN_VERSION } from "../../domain/version";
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
import { agentManifest } from "./manifest";
import { RpcProcess } from "./rpc";
import { buildModelCatalog, modelConfig, thoughtConfig } from "./acp-models";
import { AcpSessionState } from "./acp-state";
import { acpRequestHandler } from "./acp-requests";
import { canAskAntigravityQuestions } from "./acp-questions";
import { acpUpdateListener } from "./acp-updates";
import { acpMcpServers, acpSessionRequest, discoverModels } from "./acp-setup";
import {
  applyEffort,
  configSetter,
  configureOpenCodeMode,
  selectMode,
  selectModel,
  type AcpConnection,
} from "./acp-selection";
import { acpAccessError, acpTurns } from "./acp-turns";
import { acpSessionUsage, inspectAcp } from "./acp-inspect";
import type {
  SessionOptions,
  EventSink,
  NativeSession,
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

type DiscoveredModels = Awaited<ReturnType<typeof discoverModels>>;

function currentModelReader(
  { agent, options, acpState }: AcpConnection,
  session: any,
  discovered: DiscoveredModels,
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

async function initializeAcp({ rpc, agent, options }: AcpConnection) {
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
  return init;
}

async function openSessionRecord(connection: AcpConnection, init: any) {
  const { rpc, agent, options, acpState } = connection;
  acpState.mcpServers = acpMcpServers(agent.engine, options, init);
  const resume = !!options.resume && !!init.agentCapabilities?.loadSession;
  const request = acpSessionRequest(
    agent,
    options,
    init.agentCapabilities,
    resume,
  );
  const session = await rpc.request(request.method, {
    ...request.params,
    mcpServers: acpState.mcpServers,
  });
  acpState.id = resume ? options.resume! : session.sessionId;
  acpState.configOptions = session.configOptions || [];
  acpState.legacyModels = session.models?.availableModels || [];
  acpState.agents = [
    ...(init.agentCapabilities?.agents || []),
    ...(session.agents || []),
  ];
  acpState.currentModeId = session.modes?.currentModeId;
  return session;
}

async function configureSession(connection: AcpConnection, init: any) {
  const { agent, acpState } = connection;
  const session = await openSessionRecord(connection, init);
  const modes: any[] = session.modes?.availableModes || [];
  const discovered = await discoverModels(agent, acpState, modes);
  const configuredMode =
    agent.engine === "opencode" && (await configureOpenCodeMode(connection));
  if (!configuredMode)
    await selectMode(connection, {
      modes,
      modelsInModes: discovered.modelsInModes,
    });
  await selectModel(connection, init);
  return {
    currentModel: currentModelReader(connection, session, discovered),
    hasPlan: configuredMode
      ? configuredMode.hasPlan
      : modes.some((mode) => mode.id === "plan"),
  };
}

async function acpModelCatalog(
  { rpc, agent, acpState }: AcpConnection,
  currentModel: () => string | undefined,
) {
  const cursor = agent.engine === "cursor";
  const cursorModels =
    cursor && modelConfig(acpState.configOptions)
      ? await listCursorModelOptions(rpc).catch(() => [])
      : [];
  return () => {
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
}

async function useLargestCursorContext({ rpc, acpState }: AcpConnection) {
  const context = acpState.configOptions.find(
    (option) => option.id === "context" && option.type === "select",
  );
  const largest = largestCursorContext(context);
  if (!largest || largest === context.currentValue) return;
  await configSetter(rpc, acpState)(context.id, largest);
  if (
    acpState.configOptions.find((option) => option.id === context.id)
      ?.currentValue !== largest
  )
    throw new Error(t("cursor.contextUnconfirmed"));
}

function selectedEffort({ agent, acpState }: AcpConnection) {
  if (agent.engine === "cursor") {
    const effort = cursorEffortConfig(acpState.configOptions);
    return effort && cursorEffort(effort.currentValue);
  }
  return thoughtConfig(acpState.configOptions)?.currentValue;
}

function steering({ rpc, acpState }: AcpConnection) {
  return {
    async steer(prompt: string) {
      await rpc.request("session/steer", {
        sessionId: acpState.id,
        prompt: [{ type: "text", text: prompt }],
      });
    },
  };
}

async function startAcpSession(
  connection: AcpConnection,
): Promise<NativeSession> {
  const { rpc, agent, options, acpState } = connection;
  const name = agentManifest(agent.engine).name;
  const init = await initializeAcp(connection);
  const { currentModel, hasPlan } = await configureSession(connection, init);
  if (agent.engine === "cursor") await useLargestCursorContext(connection);
  const catalog = await acpModelCatalog(connection, currentModel);
  const settings = await applyEffort(
    connection,
    catalog().find((model) => model.id === currentModel()),
  );
  return {
    id: acpState.id,
    engine: agent.engine,
    capabilities: {
      resume: !!init.agentCapabilities?.loadSession,
      multiRoot: agent.multiRoot ?? true,
      mcp: true,
      plan: hasPlan,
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
        return selectedEffort(connection);
      },
      ultracode: settings.ultracode,
    },
    readUsage: acpSessionUsage(agent, acpState),
    ...(init.agentCapabilities?.steer ? steering(connection) : {}),
    async inspect(kind) {
      return inspectAcp(acpState, name, kind);
    },
    ...acpTurns(
      rpc,
      { engine: agent.engine, name, instructions: options.instructions },
      acpState,
    ),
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
  rpc.handler = acpRequestHandler(
    { engine: agent.engine, name },
    { options, sink, acpState },
  );
  rpc.on("notification", acpUpdateListener(name, sink, acpState));
  try {
    return await startAcpSession({ rpc, agent, options, acpState });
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
