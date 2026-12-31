import type { CodegraphStatus, Failure } from "../../domain/managed-tools";
import { homedir } from "node:os";
import { t } from "../../i18n/core";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stateDirectory, type Store } from "../storage/store";
import type { EngineId, PortableMcp, SessionOptions } from "../../domain/types";
import type { ManagedTool } from "../../ports/managed-tool";
import { hasUserCodegraph } from "./config";
import { codegraphEnvironment, serveLimits } from "./process";
import { CodegraphError, toFailure, withDiskErrorCode } from "./errors";
import { projectIndex, rootDirectory } from "./project-index";
import { removeUnheldBundles, retainBundle } from "./bundles";
import { CodegraphVersions } from "./detection";
import { CodegraphIndexing } from "./indexing";
import { installLatestCodegraph } from "./installer";
import type { CodegraphOptions } from "./options";
import {
  followInstall,
  installDeadline,
  interruptedInstall,
} from "../updates/managed-install";
export { hasCodegraph } from "./config";
export type { CodegraphOptions } from "./options";

const serverName = "codegraph";

export function assetName(platform: string, arch: string) {
  return ["linux", "darwin"].includes(platform) &&
    ["x64", "arm64"].includes(arch)
    ? `codegraph-${platform}-${arch}.tar.gz`
    : undefined;
}

export class Codegraph implements ManagedTool<CodegraphStatus> {
  static readonly id = "codegraph";
  readonly id = Codegraph.id;
  private installing?: AbortController;
  private completion?: Promise<CodegraphStatus>;
  private removal?: Promise<CodegraphStatus>;
  private progress?: CodegraphStatus["progress"];
  private installFailure?: Failure;
  private listeners = new Set<(status: CodegraphStatus) => void>();
  private notifications = new Set<Promise<void>>();
  private stopping = false;
  private versions = new CodegraphVersions();
  private indexing = new CodegraphIndexing({
    home: () => this.home,
    timeoutMs: () => this.options.initializeTimeoutMs,
    processEnvironment: () => this.processEnvironment,
    findExecutable: async (signal) => {
      const found = await this.detect(signal);
      if (found && !signal.aborted) this.retainBundle(found.executable);
      return found?.executable;
    },
    status: (root) => this.status(root),
  });

  constructor(
    private store: Pick<Store, "preference" | "setPreference">,
    private options: CodegraphOptions = {},
  ) {}

  get dir() {
    return this.options.dir || join(stateDirectory(), "codegraph");
  }
  get managedPath() {
    return join(this.dir, "current/bin/codegraph");
  }
  get enabled() {
    return this.store.preference("codegraph") === "1";
  }
  private get asset() {
    return assetName(
      this.options.platform || process.platform,
      this.options.arch || process.arch,
    );
  }
  private get home() {
    return this.options.home || homedir();
  }
  private get processEnvironment(): Record<string, string> {
    return this.options.home
      ? {
          HOME: this.home,
          USERPROFILE: this.home,
          XDG_CONFIG_HOME: join(this.home, ".config"),
          XDG_CACHE_HOME: join(this.home, ".cache"),
          XDG_STATE_HOME: join(this.home, ".local/state"),
        }
      : {};
  }

  onChange(listener: (status: CodegraphStatus) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed(): Promise<void> {
    if (this.stopping || !this.listeners.size) return Promise.resolve();
    const work = (async () => {
      const status = await this.status();
      for (const listener of this.listeners)
        try {
          listener(status);
        } catch {}
    })();
    const completion = work.finally(() => {
      this.notifications.delete(completion);
    });
    this.notifications.add(completion);
    return completion;
  }

  detect(signal?: AbortSignal) {
    const onPath =
      this.options.executable === undefined
        ? Bun.which("codegraph")
        : this.options.executable;
    return this.versions.find({
      managedPath: this.managedPath,
      onPath,
      probe: {
        cwd: this.home,
        timeout: this.options.versionTimeoutMs,
        signal,
        env: this.processEnvironment,
      },
    });
  }

  async status(root?: string): Promise<CodegraphStatus> {
    const status = await this.installationStatus();
    if (root !== undefined)
      status.project = await this.indexing.projectStatus(root);
    return status;
  }

  private installingStatus(): CodegraphStatus {
    return {
      state: "installing",
      enabled: this.enabled,
      progress: this.progress,
    };
  }

  private async installationStatus(): Promise<CodegraphStatus> {
    if (this.installing) return this.installingStatus();
    const found = await this.detect();
    if (this.installing) return this.installingStatus();
    const enabled = this.enabled;
    if (found)
      return {
        state: "ready",
        enabled,
        source: found.source,
        path: found.executable,
        version: found.version,
        ...(this.installFailure ? { error: this.installFailure } : {}),
      };
    if (!this.asset)
      return { state: "unsupported", enabled, error: { code: "unsupported" } };
    return this.installFailure
      ? { state: "error", enabled, error: this.installFailure }
      : { state: "absent", enabled };
  }

  async setEnabled(enabled: boolean) {
    this.store.setPreference("codegraph", enabled ? "1" : "0");
    return this.status();
  }
  uninstall(): Promise<CodegraphStatus> {
    if (this.removal) return this.removal;
    return (this.removal = this.remove().finally(() => {
      this.removal = undefined;
    }));
  }

  private async remove() {
    if (this.completion)
      throw new Error(
        t("extensions.cancelBeforeUninstall", { name: "CodeGraph" }),
      );
    if ((await this.detect())?.source === "path")
      throw new Error(t("extensions.pathOwned", { name: "CodeGraph" }));
    if (this.completion)
      throw new Error(
        t("extensions.cancelBeforeUninstall", { name: "CodeGraph" }),
      );
    this.store.setPreference("codegraph", "0");
    await withDiskErrorCode(
      rm(join(this.dir, "current"), { force: true, recursive: true }),
    );
    await removeUnheldBundles(resolve(this.dir, "versions"));
    this.versions.clear();
    this.installFailure = undefined;
    await this.changed();
    return this.status();
  }
  cancelInstall() {
    this.installing?.abort();
  }
  cancelInstallAndReadStatus() {
    this.cancelInstall();
    return this.status();
  }
  cancelInitialize(root: string) {
    this.indexing.cancel(root);
  }
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.cancelInstall();
    this.indexing.cancelAll();
    await Promise.all([
      this.completion,
      this.removal,
      ...this.indexing.pending(),
    ]);
    await Promise.all(this.notifications);
    this.listeners.clear();
  }

  install(): Promise<CodegraphStatus> {
    if (this.removal)
      return Promise.reject(
        new Error(t("extensions.uninstalling", { name: "CodeGraph" })),
      );
    if (this.completion) return this.completion;
    const installation = installDeadline(this.options.installTimeoutMs);
    this.installing = installation.abort;
    this.progress = { received: 0 };
    this.completion = followInstall(this.download(installation.signal), {
      succeeded: () => {
        this.store.setPreference("codegraph", "1");
        this.installFailure = undefined;
      },
      failed: (error) => {
        this.installFailure =
          interruptedInstall(installation) ?? toFailure(error, "network");
      },
      settled: () => {
        this.installing = undefined;
        this.progress = undefined;
      },
      readStatus: () => this.status(),
      announce: () => this.changed(),
      released: () => {
        this.completion = undefined;
      },
    });
    void this.changed();
    return this.completion;
  }

  private async download(signal: AbortSignal) {
    const asset = this.asset;
    if (!asset) throw new CodegraphError("unsupported");
    await installLatestCodegraph(asset, {
      dir: this.dir,
      options: this.options,
      processEnvironment: this.processEnvironment,
      signal,
      onProgress: (progress, shouldNotify) => {
        this.progress = progress;
        if (shouldNotify) void this.changed();
      },
    });
  }

  initialize(root: string): Promise<CodegraphStatus> {
    return this.indexing.initialize(root);
  }

  configured(
    engine: EngineId,
    options: Pick<SessionOptions, "cwd" | "originCwd" | "mcp">,
  ) {
    return hasUserCodegraph(engine, options, this.options.home);
  }

  async prepare(options: SessionOptions, engine: EngineId): Promise<void> {
    try {
      if (!this.enabled || (await this.configured(engine, options))) return;
      const root = await rootDirectory(options.cwd, this.home);
      if (!(await projectIndex(root)).complete) return;
      const found = await this.detect();
      if (!found || !this.enabled || this.indexing.isRunning(options.cwd))
        return;
      options.mcp = {
        ...options.mcp,
        [serverName]: this.server(found.executable, options.cwd),
      };
      options.instructions +=
        "\n\nCodeGraph is available as the MCP server `codegraph` for the indexed project at " +
        JSON.stringify(options.cwd) +
        ". Use it to inspect symbols, references and dependencies in this project. Keep queries within the session's authorized workspace.";
    } catch {}
  }

  private retainBundle(executable: string) {
    retainBundle(resolve(this.dir, "versions"), executable);
  }

  server(executable: string, root: string): PortableMcp {
    this.retainBundle(executable);
    return {
      type: "stdio",
      command: executable,
      args: ["serve", "--mcp", "--path", root],
      env: { ...codegraphEnvironment, ...serveLimits },
    };
  }
}
