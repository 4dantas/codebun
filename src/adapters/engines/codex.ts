import { accountEnvironment } from "./account-environment";
import type { AccountEngineId } from "../../domain/types";
import { CODEBUN_VERSION } from "../../domain/version";
import { sessionEnvironment } from "./session-environment";
import { t } from "../../i18n/core";
import { replaceCatalogue } from "../../application/models";
import { nativeAuthStatus, loginHint } from "../auth/native";
import { resolveSettings } from "./model-settings";
import { codexUsage, usageFailure, usageResult } from "./usage";
import {
  createNativeAuthenticationError,
  nativeAuthenticationError,
} from "./native-authentication";
import { RpcProcess, executableProbe } from "./rpc";
import { readModels, withInitializedAppServer } from "./codex-app-server";
import { inspectCodex, isCodexGoalBridgeReady } from "./codex-inspect";
import { codexRequestHandler } from "./codex-requests";
import {
  codexSessionArgs,
  codexThreadConfig,
  codexThreadParams,
} from "./codex-session-config";
import { CodexTurns } from "./codex-turns";
import type {
  EngineAdapter,
  SessionOptions,
  EventSink,
  NativeSession,
  Probe,
  ModelOption,
  AgentUsage,
} from "../../domain/types";

export class CodexAdapter implements EngineAdapter {
  constructor(private executable?: string, readonly id: "codex" | AccountEngineId = "codex") {}
  async readUsage(cwd: string): Promise<AgentUsage> {
    const executable = this.executable || Bun.which("codex");
    const source = "Codex App Server · account/rateLimits/read";
    if (!executable)
      return usageResult(
        this.id,
        [],
        source,
        t("usage.install", { name: "Codex CLI" }),
      );
    try {
      return await withInitializedAppServer(
        executable,
        cwd,
        "codebun-usage",
        async (rpc) => {
          const account = await rpc.request("account/read", {}, 15000);
          if (account.requiresOpenaiAuth && !account.account)
            throw createNativeAuthenticationError(this.id);
          return { ...codexUsage(await rpc.request("account/rateLimits/read", {}, 15000)), engine: this.id };
        },
        accountEnvironment(this.id),
      );
    } catch (error) {
      return usageFailure(this.id, error, source);
    }
  }
  async listModels(cwd: string): Promise<ModelOption[]> {
    const executable = this.executable || Bun.which("codex");
    if (!executable) throw new Error(t("codex.install"));
    return withInitializedAppServer(
      executable,
      cwd,
      "codebun-models",
      readModels,
      accountEnvironment(this.id),
    );
  }
  async probe(): Promise<Probe> {
    const found = await executableProbe(this.executable || "codex");
    const status = found.executable
      ? await nativeAuthStatus(this.id, found.executable)
      : { auth: t("auth.official", { name: "Codex" }) };
    return {
      engine: this.id,
      ...found,
      ...status,
      available: !!found.executable,
      error: !found.executable
        ? t("codex.install")
        : status.authenticated === false
          ? t("auth.signInWith", { command: loginHint(this.id) })
          : undefined,
    };
  }
  async open(options: SessionOptions, sink: EventSink): Promise<NativeSession> {
    const executable = this.executable || Bun.which("codex");
    if (!executable) throw new Error(t("codex.notFound"));
    const rpc = new RpcProcess(
      executable,
      codexSessionArgs(options.bridge),
      options.cwd,
      await sessionEnvironment(options, accountEnvironment(this.id)),
    );
    const turns = new CodexTurns(rpc, sink);
    rpc.handler = codexRequestHandler(options, sink);
    try {
      return await this.startThread(rpc, turns, options);
    } catch (error) {
      const auth = nativeAuthenticationError(error, this.id);
      if (auth) {
        await rpc.close().catch(() => {});
        throw auth;
      }
      await rpc.close();
      throw error;
    }
  }
  private async startThread(
    rpc: RpcProcess,
    turns: CodexTurns,
    options: SessionOptions,
  ): Promise<NativeSession> {
    await rpc.request("initialize", {
      clientInfo: { name: "codebun", title: "CodeBun", version: CODEBUN_VERSION },
    });
    rpc.notify("initialized");
    const account = await rpc.request("account/read", {});
    if (account.requiresOpenaiAuth === true && !account.account)
      throw createNativeAuthenticationError(this.id);
    const modelOptions = await readModels(rpc);
    const config = await codexThreadConfig(options);
    const params = codexThreadParams(options, config);
    const thread = await rpc.request(
      options.resume ? "thread/resume" : "thread/start",
      options.resume ? { ...params, threadId: options.resume } : { ...params },
    );
    const threadId: string = thread.thread.id;
    turns.threadId = threadId;
    const selectedModel =
      thread.model ||
      options.model ||
      modelOptions.find((model) => model.isDefault)?.id;
    const selected = modelOptions.find((model) => model.id === selectedModel);
    const settings = resolveSettings(selected, options);
    const turnParams = {
      cwd: options.cwd,
      model: selectedModel,
      ...(settings.effort ? { effort: settings.effort } : {}),
      ...(config.model_reasoning_summary === undefined
        ? { summary: "auto" }
        : {}),
      approvalPolicy: "never",
      sandboxPolicy: {
        type: options.readOnly ? "readOnly" : "dangerFullAccess",
      },
    };
    const adapter = this;
    return {
      id: threadId,
      engine: this.id,
      capabilities: {
        resume: true,
        multiRoot: true,
        mcp: true,
        plan: true,
        nativeSubagents: true,
        models: modelOptions.map((model) => model.id),
        modelOptions,
        selectedModel,
        effort:
          settings.effort || thread.reasoningEffort || selected?.defaultEffort,
        ultracode: settings.ultracode,
      },
      readUsage: () => adapter.readUsage(options.originCwd),
      async listModels(this: NativeSession) {
        return replaceCatalogue(this.capabilities, await readModels(rpc));
      },
      isGoalBridgeReady: options.bridge ? () => isCodexGoalBridgeReady(rpc, threadId) : undefined,
      inspect: (kind) => inspectCodex(rpc, options, threadId, kind),
      turn: (prompt) => turns.start(prompt, turnParams),
      steer: (prompt) => turns.steer(prompt),
      subagentMessenger: (agentId) => turns.subagentMessenger(agentId),
      interrupt: () => turns.interrupt(),
      async close() {
        await rpc.close();
      },
    };
  }
}
