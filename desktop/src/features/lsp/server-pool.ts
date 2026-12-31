import type { HostContext } from "../api/host";
import type { createDiagnosticsBoard } from "./diagnostics-board";
import type { hostMessages } from "./host-i18n";
import { createRestartBudget } from "./restart-budget";
import type { Server } from "./server";
import { availableInstaller, resolveServerCommand } from "./server-catalog";
import { ServerInstaller } from "./server-installer";
import { launchServer, type LaunchHost } from "./server-launch";
import type { Notices, ServerConfig, ServerState } from "./shared";

const idleServerTimeoutMs = 2 * 60_000;

type Documents = [path: string, text: string][];

interface PoolDependencies {
  context: HostContext<Notices>;
  messages: () => (typeof hostMessages)[keyof typeof hostMessages];
  diagnostics: ReturnType<typeof createDiagnosticsBoard>;
  reopen: (documents: Documents) => void;
}

const editorDocuments = (server: Server): Documents => [
  ...new Map([
    ...[...server.texts].filter(([path]) => !server.diagnosticReads.get(path)?.ownsDocument),
    ...[...server.pending].map(([path, { text }]) => [path, text] as const),
  ]),
];

export class ServerPool {
  private readonly servers = new Map<string, Server>();
  private readonly errors = new Map<string, string>();
  private readonly restarts = createRestartBudget();
  private readonly installer: ServerInstaller;
  private readonly launchHost: LaunchHost;
  private releaseHold?: () => void;

  constructor(private readonly dependencies: PoolDependencies) {
    const { context, messages, diagnostics } = dependencies;
    this.installer = new ServerInstaller({
      context,
      messages,
      errors: this.errors,
      isRunning: (serverId) => this.servers.has(serverId),
    });
    this.launchHost = {
      context,
      messages,
      diagnostics,
      errors: this.errors,
      isRunning: (server) => this.isRunning(server),
      stop: (server, error) => this.stop(server, error),
      handleExit: (server, code, stderr) => this.reportUnexpectedExit(server, code, stderr),
    };
  }

  install(config: ServerConfig) {
    return this.installer.install(config);
  }

  start(config: ServerConfig) {
    return launchServer(this.launchHost, config, (server) => this.servers.set(config.id, server));
  }

  isRunning(server: Server) {
    return this.servers.get(server.config.id) === server;
  }

  get(serverId: string) {
    return this.servers.get(serverId);
  }

  running() {
    return [...this.servers.values()];
  }

  holdWorkspace() {
    this.releaseHold ??= this.dependencies.context.hold();
  }

  forgetError(serverId: string) {
    this.errors.delete(serverId);
    this.restarts.reset(serverId);
  }

  stop(server: Server, error?: string) {
    if (!this.isRunning(server)) return;
    clearTimeout(server.idle);
    this.servers.delete(server.config.id);
    server.pending.clear();
    for (const read of server.diagnosticReads.values()) read.end();
    server.diagnosticReads.clear();
    server.rpc.fail(error ?? "stopped");
    server.child.kill();
    this.dependencies.diagnostics.clearFrom(server);
    server.documents.clear();
    server.texts.clear();
    if (error) this.errors.set(server.config.id, error);
    this.dependencies.context.emit("server", { id: server.config.id, running: false, error });
    this.releaseHoldWhenNothingIsOpen();
  }

  stopWhenIdle(server: Server) {
    const { context } = this.dependencies;
    clearTimeout(server.idle);
    if (!server.documents.size && !server.pending.size) {
      const runCallback = context.callback ?? ((work: () => unknown) => work());
      server.idle = setTimeout(
        () => runCallback(() => this.stop(server)),
        idleServerTimeoutMs,
      );
    }
    this.releaseHoldWhenNothingIsOpen();
  }

  stateOf(config: ServerConfig): ServerState {
    const { context } = this.dependencies;
    return {
      ...config,
      found: resolveServerCommand(config, context.root(), context)?.[0],
      running: this.servers.has(config.id),
      error: this.errors.get(config.id),
      installCommand: availableInstaller(config.id, context)?.command,
      installing: this.installer.isInstalling(config.id) || undefined,
    };
  }

  private releaseHoldWhenNothingIsOpen() {
    if (
      this.releaseHold &&
      !this.running().some((server) => server.documents.size)
    ) {
      this.releaseHold();
      this.releaseHold = undefined;
    }
  }

  private reportUnexpectedExit(server: Server, code: number | null, stderr: string) {
    const { context, messages, reopen } = this.dependencies;
    if (!this.isRunning(server)) return;
    const lastErrorLine = stderr.trim().split("\n").at(-1) ?? "";
    const reason = `${server.config.name}: ${lastErrorLine || messages().exited(code)}`;
    const documents = editorDocuments(server);
    this.stop(server, reason);
    context.toast("error", reason);
    if (documents.length && this.restarts.take(server.config.id)) reopen(documents);
  }
}
