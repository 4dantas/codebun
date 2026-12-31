import type { RtkStatus, RtkSavingsReport } from "../../domain/rtk";
import { dirname, join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { t } from "../../i18n/core";
import type { ManagedTool } from "../../ports/managed-tool";
import type { Preferences } from "../../ports/persistence";
import { engines, providerEngine, type EngineId, type SessionOptions } from "../../domain/types";
import { agentManifest, resolveEngineHome } from "../engines/manifest";
import { executableFingerprint } from "../engines/executable-fingerprint";
import { stateDirectory } from "../storage/store";
import { rtkDetectors } from "./engine-configuration";
import {
  installationFailure,
  installRtkExecutable,
  probeRtkVersion,
  rtkAssetName,
  RtkInstallError,
  withRtkDiskError,
  type RtkInstallOptions,
} from "./installation";
import { readRtkSavings } from "./savings";

export { claudeHook } from "./hook";
export { filteredByDay } from "./savings";

export interface RtkOptions extends RtkInstallOptions {
  executable?: string | null;
  home?: string;
}



export const prefixCommandsInstruction =
  "RTK is installed: it prints the same information in compact form, so you spend fewer tokens. Prefix these shell commands with `rtk`: git (`rtk git status`, `rtk git diff`, `rtk git log`), search and listing (`rtk grep pattern src`, `rtk rg pattern`, `rtk ls src`, `rtk find . -name '*.ts'`), test, lint and build runners (`rtk cargo test`, `rtk pytest -q`, `rtk tsc`, `rtk npm run build`), `rtk gh …` and `rtk docker …`. In a chain, prefix each of them (`rtk git add . && rtk git commit -m msg`). Run every other command as it is, and run one of these without the prefix when you need its raw output. Never wrap a command in `rtk proxy`: it compacts nothing.";

export const filteringHabitsInstruction =
  "Run test, lint, typecheck and build commands on their own, without piping them into `grep`, `head` or `tail` and without `2>&1 |`: rtk already condenses their output to the failures and a summary, and a pipe turns that off. `rtk exec` does not exist, and `rtk read` takes no line range (`--start-line`, `--end-line`): read part of a file with `sed -n '120,180p' file`.";

interface RtkExecutable {
  executable: string;
  version: string;
  source: "managed" | "path";
}

const defaultInstallTimeoutMs = 300_000;

export class Rtk implements ManagedTool<RtkStatus> {
  static readonly id = "rtk";
  readonly id = Rtk.id;
  readonly preparesSideQuestions = true;
  private installing?: AbortController;
  private completion?: Promise<RtkStatus>;
  private removal?: Promise<RtkStatus>;
  private progress?: RtkStatus["progress"];
  private failure?: RtkStatus["error"];
  private versions = new Map<string, { fingerprint: string; version: string }>();

  constructor(
    private store: Pick<Preferences, "preference" | "setPreference">,
    private options: RtkOptions = {},
    private readonly onEnabledChange?: (enabled: boolean) => void,
  ) {}

  get enabled() {
    return this.store.preference("rtk") !== "0";
  }
  setEnabled(enabled: boolean) {
    this.store.setPreference("rtk", enabled ? "1" : "0");
    this.onEnabledChange?.(enabled);
  }

  get managedPath() {
    return resolve(this.options.dir ?? join(stateDirectory(), "rtk"), "rtk");
  }

  private get asset() {
    return rtkAssetName(this.options.platform ?? process.platform, this.options.arch ?? process.arch);
  }

  async detect(): Promise<RtkExecutable | undefined> {
    const onPath = this.options.executable === undefined
      ? Bun.which("rtk")
      : this.options.executable;
    const pathVersion = onPath ? await this.readVersion(onPath) : undefined;
    if (onPath && pathVersion)
      return { executable: onPath, version: pathVersion, source: "path" };
    const executable = this.managedPath;
    const version = await this.readVersion(executable);
    if (version) return { executable, version, source: "managed" };
  }

  private async readVersion(executable: string) {
    const fingerprint = await executableFingerprint(executable);
    const cached = this.versions.get(executable);
    if (fingerprint && cached?.fingerprint === fingerprint) return cached.version;
    this.versions.delete(executable);
    if (!fingerprint) return;
    const version = await probeRtkVersion(executable, this.options.versionTimeoutMs)
      .catch(() => undefined);
    if (!version || fingerprint !== await executableFingerprint(executable)) return;
    this.versions.set(executable, { fingerprint, version });
    return version;
  }

  install(): Promise<RtkStatus> {
    if (this.removal)
      return Promise.reject(new Error(t("extensions.uninstalling", { name: "RTK" })));
    if (this.completion) return this.completion;
    const abort = new AbortController();
    this.installing = abort;
    this.progress = { received: 0 };
    this.completion = this.finishInstallation(abort).finally(() => {
      this.completion = undefined;
    });
    return this.completion;
  }

  private async finishInstallation(abort: AbortController) {
    const deadline = AbortSignal.timeout(this.options.installTimeoutMs ?? defaultInstallTimeoutMs);
    const signal = AbortSignal.any([abort.signal, deadline]);
    try {
      const asset = this.asset;
      if (!asset) throw new RtkInstallError("unsupported");
      await installRtkExecutable({
        asset,
        destination: this.managedPath,
        signal,
        options: this.options,
        onProgress: (progress) => { this.progress = progress; },
      });
      this.failure = undefined;
    } catch (error) {
      this.failure = installationFailure(error, abort.signal, deadline);
    } finally {
      this.installing = undefined;
      this.progress = undefined;
    }
    if (!this.failure) this.setEnabled(true);
    return this.status();
  }

  cancelInstallAndReadStatus() {
    this.installing?.abort();
    return this.completion ?? this.status();
  }

  uninstall(): Promise<RtkStatus> {
    if (this.removal) return this.removal;
    this.removal = this.removeInstallation().finally(() => {
      this.removal = undefined;
    });
    return this.removal;
  }

  private async removeInstallation() {
    if (this.completion)
      throw new Error(t("extensions.cancelBeforeUninstall", { name: "RTK" }));
    if ((await this.detect())?.source === "path")
      throw new Error(t("extensions.pathOwned", { name: "RTK" }));
    await withRtkDiskError(rm(this.managedPath, { force: true }));
    this.versions.delete(this.managedPath);
    this.failure = undefined;
    this.setEnabled(false);
    return this.status();
  }

  async shutdown(): Promise<void> {
    this.installing?.abort();
    await Promise.all([this.completion, this.removal]);
  }

  async configured(engine: EngineId, cwd: string): Promise<boolean> {
    return rtkDetectors[providerEngine(engine)]?.(
      resolveEngineHome(engine, this.options.home),
      cwd,
    ) ?? false;
  }

  async status(cwd = process.cwd()): Promise<RtkStatus> {
    const installation = this.installing;
    const [found, configured] = await Promise.all([
      installation ? undefined : this.detect(),
      Promise.all(engines.map((engine) => this.configured(engine, cwd))),
    ]);
    const savings = found && (await readRtkSavings(found.executable, { home: this.options.home }));
    if (installation !== this.installing) return this.status(cwd);
    return {
      ...this.installationStatus(found),
      available: !!found,
      version: found?.version,
      source: found?.source,
      enabled: this.enabled,
      engines: Object.fromEntries(
        engines.map((engine, index) => [
          engine,
          { configured: configured[index]! },
        ]),
      ) as RtkStatus["engines"],
      savings,
    };
  }

  private installationStatus(found: RtkExecutable | undefined): Pick<RtkStatus, "state" | "error" | "progress"> {
    if (this.installing) return { state: "installing", progress: this.progress };
    if (found) return { state: "ready", ...(this.failure ? { error: this.failure } : {}) };
    if (!this.asset) return { state: "unsupported", error: { code: "unsupported" } };
    return this.failure ? { state: "error", error: this.failure } : { state: "absent" };
  }

  async readSavings(cwd: string): Promise<RtkSavingsReport> {
    const found = await this.detect();
    if (!found) return {};
    const { home } = this.options;
    const [savings, project] = await Promise.all([
      readRtkSavings(found.executable, { home, withHistory: true }),
      readRtkSavings(found.executable, { home, cwd, withHistory: true }),
    ]);
    return { savings, project };
  }

  async prepare(options: SessionOptions, engine: EngineId) {
    try {
      if (!this.enabled) return;
      const found = await this.detect();
      if (!found) return;
      if (found.source === "managed") options.rtkDirectory = dirname(found.executable);
      if (!(await this.configured(engine, options.cwd))) {
        if (providerEngine(engine) === "claude") options.rtk = found.executable;
        else options.instructions += "\n\n" + prefixCommandsInstruction;
      }
      options.instructions += "\n\n" + filteringHabitsInstruction;
    } catch {}
  }

  async initCommand(engine: EngineId): Promise<string[]> {
    const found = await this.detect();
    if (!found) throw new Error(t("rtk.notInstalled"));
    if (found.source === "managed") throw new Error(t("rtk.configureRequiresPath"));
    const args = agentManifest(engine).rtkInitArgs;
    if (!args.length) throw new Error(t("rtk.sessionOnly"));
    return [found.executable, "init", ...args];
  }
}
