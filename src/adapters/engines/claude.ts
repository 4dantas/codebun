import { sessionEnvironment } from "./session-environment";
import { accountEnvironment } from "./account-environment";
import type { AccountEngineId } from "../../domain/types";
import { t } from "../../i18n/core";
import { nativeAuthStatus, loginHint } from "../auth/native";
import { resolveSettings, withTimeout } from "./model-settings";
import { claudeUsage, usageFailure, usageResult } from "./usage";
import {
  createNativeAuthenticationError,
  nativeAuthenticationError,
} from "./native-authentication";
import type {
  Query,
  SDKControlInitializeResponse,
} from "@anthropic-ai/claude-agent-sdk";
import { executableProbe } from "./rpc";
import { replaceCatalogue } from "../../application/models";
import {
  appliedSettings,
  claudeSdk,
  ClaudePromptStream,
  modelCatalog,
  readClaudeMetadata,
  selectedModel,
} from "./claude-metadata";
import { claudeQueryOptions } from "./claude-options";
import { isClaudeGoalBridgeReady } from "./claude-bridge";
import { ClaudeTurns } from "./claude-turns";
import type {
  EngineAdapter,
  Probe,
  SessionOptions,
  EventSink,
  NativeSession,
  ModelOption,
  AgentUsage,
  NativeResource,
} from "../../domain/types";

export { todoWritePlan } from "./claude-turns";

const usageSource = "Claude Code · SDK usage (experimental)";

function withoutShadowWarning<T>(run: () => T): T {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: unknown, ...rest: any[]) => {
    if (rest[0]?.code !== "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED")
      (emitWarning as any).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

async function requestedSettings(executable: string, options: SessionOptions, environment?: NodeJS.ProcessEnv) {
  if (!options.effort && !options.ultracode) return undefined;
  return readClaudeMetadata(
    executable,
    options.originCwd,
    async (stream, init) => {
      const native = await appliedSettings(stream);
      const selected = selectedModel(init, native.model || options.model);
      return resolveSettings(
        modelCatalog(init).find((model) => model.id === selected),
        options,
      );
    },
    options.model,
    environment,
  );
}

async function sessionUsage(stream: Query): Promise<AgentUsage> {
  const read = (stream as unknown as Record<string, unknown>)
    .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof read !== "function") return usageResult("claude", [], usageSource);
  try {
    return claudeUsage(
      await withTimeout(
        stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
          skipBehaviors: true,
        }),
      ),
    );
  } catch (error) {
    return usageFailure("claude", error, usageSource);
  }
}

async function inspectClaude(
  stream: Query,
  init: SDKControlInitializeResponse,
  kind: NativeResource["kind"],
): Promise<NativeResource[]> {
  if (kind === "skill" || kind === "command")
    return (init.commands || []).map((command) => ({
      kind,
      name: command.name,
      origin: "Claude Code",
      status: t("adapter.commandAnnounced"),
      description: command.description || undefined,
      command: `/${command.name}`,
    }));
  if (kind === "agent")
    return (init.agents || []).map((agent) => ({
      kind: "agent",
      name: agent.name,
      origin: "Claude Code",
      status: t("claude.agentAnnounced"),
    }));
  if (kind === "mcp")
    return (await stream.mcpServerStatus()).map((server) => ({
      kind: "mcp",
      name: server.name,
      origin: "Claude Code",
      status: server.status,
    }));
  return [];
}

export class ClaudeAdapter implements EngineAdapter {
  constructor(private executable?: string, readonly id: "claude" | AccountEngineId = "claude") {}
  async readUsage(cwd: string): Promise<AgentUsage> {
    const executable = this.executable || Bun.which("claude");
    if (!executable)
      return usageResult(
        this.id,
        [],
        usageSource,
        t("usage.install", { name: "Claude Code" }),
      );
    try {
      const auth = await nativeAuthStatus(this.id, executable, cwd);
      if (auth.authenticated === false)
        throw createNativeAuthenticationError(this.id);
      return await readClaudeMetadata(executable, cwd, async (stream) => {
        const report = claudeUsage(
          await stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(
            { skipBehaviors: true },
          ),
        );
        delete report.session;
        return { ...report, engine: this.id };
      }, undefined, accountEnvironment(this.id));
    } catch (error) {
      return usageFailure(this.id, error, usageSource);
    }
  }
  async listModels(cwd: string): Promise<ModelOption[]> {
    const executable = this.executable || Bun.which("claude");
    if (!executable)
      throw new Error(t("usage.install", { name: "Claude Code" }));
    return readClaudeMetadata(executable, cwd, async (_stream, init) =>
      modelCatalog(init), undefined, accountEnvironment(this.id),
    );
  }
  async probe(): Promise<Probe> {
    const found = await executableProbe(this.executable || "claude");
    const status = found.executable
      ? await nativeAuthStatus(this.id, found.executable)
      : { auth: t("auth.official", { name: "Claude Code" }) };
    return {
      engine: this.id,
      ...found,
      ...status,
      available: !!found.executable,
      error: !found.executable
        ? t("claude.install")
        : status.authenticated === false
          ? t("auth.signInWith", { command: loginHint(this.id) })
          : undefined,
    };
  }
  async open(options: SessionOptions, sink: EventSink): Promise<NativeSession> {
    const executable = this.executable || Bun.which("claude");
    if (!executable) throw new Error(t("claude.notFound"));
    const authentication = await nativeAuthStatus(
      this.id,
      executable,
      options.originCwd,
    );
    if (authentication.authenticated === false)
      throw createNativeAuthenticationError(this.id);
    const environment = accountEnvironment(this.id);
    const settings = await requestedSettings(executable, options, environment);
    const prompts = new ClaudePromptStream();
    const turns = new ClaudeTurns(sink, prompts, options.resume);
    const queryOptions = claudeQueryOptions(
      executable,
      options,
      settings,
      sink,
      await sessionEnvironment(options, environment),
    );
    queryOptions.hooks = {
      ...queryOptions.hooks,
      PostToolUse: [{ hooks: [turns.inbox.deliver] }],
      SubagentStop: [{ hooks: [turns.inbox.deliver] }],
    };
    const { query } = await claudeSdk();
    const stream = withoutShadowWarning(() =>
      query({ prompt: prompts, options: queryOptions }),
    );
    const consuming = turns.consume(stream);
    try {
      return await this.nativeSession(options, stream, turns, settings, {
        close: async () => {
          prompts.close();
          stream.close();
          await consuming;
        },
      });
    } catch (error) {
      prompts.close();
      stream.close();
      throw nativeAuthenticationError(error, this.id) || error;
    }
  }
  private async nativeSession(
    options: SessionOptions,
    stream: Query,
    turns: ClaudeTurns,
    requested: ReturnType<typeof resolveSettings> | undefined,
    lifecycle: Pick<NativeSession, "close">,
  ): Promise<NativeSession> {
    const init = await withTimeout(stream.initializationResult());
    const modelOptions = modelCatalog(init);
    const native = await appliedSettings(stream);
    const selected = selectedModel(init, native.model || options.model);
    const applied =
      requested ||
      resolveSettings(
        modelOptions.find((model) => model.id === selected),
        options,
      );
    if (
      applied.ultracode &&
      applied.effort &&
      native.effort &&
      native.effort !== applied.effort
    )
      throw new Error(t("claude.effortLimited"));
    const adapter = this;
    return {
      get id() {
        return turns.sessionId;
      },
      engine: this.id,
      capabilities: {
        resume: true,
        multiRoot: true,
        mcp: true,
        plan: true,
        nativeSubagents: true,
        models: modelOptions.map((model) => model.id),
        modelOptions,
        selectedModel: selected,
        effort: native.effort || applied.effort,
        ultracode: applied.ultracode,
      },
      async listModels(this: NativeSession) {
        return replaceCatalogue(
          this.capabilities,
          await adapter.listModels(options.cwd),
        );
      },
      readUsage: async () => ({ ...await sessionUsage(stream), engine: this.id }),
      isGoalBridgeReady: options.bridge ? () => isClaudeGoalBridgeReady(stream, init) : undefined,
      inspect: (kind) => inspectClaude(stream, init, kind),
      turn: (prompt) => turns.start(prompt),
      steer: (prompt) => turns.steer(prompt),
      subagentMessenger: (agentId) => turns.inbox.messenger(agentId),
      interrupt: () => turns.interrupt(stream),
      close: lifecycle.close,
    };
  }
}
