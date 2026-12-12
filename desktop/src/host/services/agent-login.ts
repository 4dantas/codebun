import { statSync } from "node:fs";
import {
  loginCommand,
  nativeAuthStatus,
  runNativeLogin,
} from "../../../../src/adapters/auth/native";
import { errorMessage, type EngineId } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { AgentConnections } from "../../../../src/application/agent-connections";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { requireEngine } from "../commands/host-command-validation";
import type { HostOptions, TerminalPort } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

interface AgentLoginContext {
  readonly core: DesktopSession;
  readonly plugins: AgentConnections;
  readonly options: Pick<HostOptions, "loginCommand">;
  readonly terminals: TerminalPort;
  activeRootPath(): string;
  guarded(operation: string, work: () => unknown): void;
  toast(kind: "info" | "error", message: string): void;
  clearProbe(engine: EngineId): void;
  refreshAgentConnections(): Promise<void>;
}

export class AgentLogin {
  private isAuthenticating = false;

  constructor(private readonly context: AgentLoginContext) {}

  async open(engine: EngineId) {
    requireEngine(engine);
    if (this.isAuthenticating) throw new Error(t("host.loginBusy"));
    const nativeLogin = (this.context.options.loginCommand ?? loginCommand)(
      engine,
    );
    if (!Bun.which(nativeLogin.command))
      throw new Error(t("auth.notInstalled", { name: agentManifest(engine).name }));
    const core = this.context.core;
    const directory = this.context.activeRootPath();
    if (!isLoginDirectoryAvailable(directory))
      throw new Error(t("workspace.activeUnavailable"));
    const { terminal, exited } = this.context.terminals.open({
      command: [nativeLogin.command, ...nativeLogin.args],
      cwd: directory,
      title: `Login · ${agentManifest(engine).name}`,
      kind: "login",
      engine,
    });
    this.isAuthenticating = true;
    this.context.guarded("login terminal exit", () =>
      exited.then(() => {
        this.context.clearProbe(engine);
      }),
    );
    this.context.guarded("login", () =>
      this.completeNativeLogin(core, engine, nativeLogin.command, exited),
    );
    return terminal;
  }

  private async completeNativeLogin(
    core: DesktopSession,
    engine: EngineId,
    command: string,
    exited: Promise<number>,
  ) {
    try {
      await this.waitForOrStopMainTurn(core, engine);
      await runNativeLogin(engine, { execute: () => exited });
      const status = await nativeAuthStatus(engine, command);
      if (status.authenticated === false)
        throw new Error(t("host.loginUnconfirmed"));
      if (core !== this.context.core) return;
      await this.reconnectAfterLogin(core, engine);
      core.notice = t("host.loginDone", { name: agentManifest(engine).name });
      core.notify();
      this.context.toast("info", core.notice);
    } catch (error) {
      this.context.toast("error", errorMessage(error));
    } finally {
      this.isAuthenticating = false;
      this.context.guarded("refresh plugins", () =>
        this.context.refreshAgentConnections(),
      );
    }
  }

  private async waitForOrStopMainTurn(core: DesktopSession, engine: EngineId) {
    if (core.main.engine !== engine || !core.main.busy) return;
    if (
      core.loginRequests.some(
        (request) => request.engine === engine && request.connection,
      )
    )
      await core.main.busy;
    else
      await core
        .stopMain()
        .catch((error) => this.context.toast("error", errorMessage(error)));
  }

  private async reconnectAfterLogin(core: DesktopSession, engine: EngineId) {
    const connection = await core.completeLogin(engine);
    if (connection)
      await core.switch(
        connection.engine,
        connection.mode,
        connection.model,
        connection.rootId,
        {
          effort: connection.effort,
          ultracode: connection.ultracode,
          allowSavedFallback: connection.allowSavedFallback,
        },
      );
    else if (
      core.main.engine === engine &&
      !core.main.busy &&
      this.context.plugins.connected(engine)
    )
      await core.switch(engine);
  }
}

function isLoginDirectoryAvailable(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}
