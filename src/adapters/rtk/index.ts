import type { RtkStatus, RtkSavingsReport, RtkDay, RtkSavings } from "../../domain/rtk";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readFile, rm } from "node:fs/promises";
import { Database } from "bun:sqlite";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { t } from "../../i18n/core";
import type { ManagedTool } from "../../ports/managed-tool";
import type { Preferences } from "../../ports/persistence";
import { engines, type EngineId, type SessionOptions } from "../../domain/types";
import { agentManifest, resolveEngineHome } from "../engines/manifest";
import { run } from "../process/process";
import { executableFingerprint } from "../engines/executable-fingerprint";
import { stateDirectory } from "../storage/store";
import {
  installRtkExecutable,
  probeRtkVersion,
  rtkAssetName,
  RtkInstallError,
  withRtkDiskError,
  type RtkInstallOptions,
} from "./installation";

export interface RtkOptions extends RtkInstallOptions {
  executable?: string | null;
  home?: string;
}



export const prefixCommandsInstruction =
  "RTK is installed: it prints the same information in compact form, so you spend fewer tokens. Prefix these shell commands with `rtk`: git (`rtk git status`, `rtk git diff`, `rtk git log`), search and listing (`rtk grep pattern src`, `rtk rg pattern`, `rtk ls src`, `rtk find . -name '*.ts'`), test, lint and build runners (`rtk cargo test`, `rtk pytest -q`, `rtk tsc`, `rtk npm run build`), `rtk gh …` and `rtk docker …`. In a chain, prefix each of them (`rtk git add . && rtk git commit -m msg`). Run every other command as it is, and run one of these without the prefix when you need its raw output. Never wrap a command in `rtk proxy`: it compacts nothing.";

export const filteringHabitsInstruction =
  "Run test, lint, typecheck and build commands on their own, without piping them into `grep`, `head` or `tail` and without `2>&1 |`: rtk already condenses their output to the failures and a summary, and a pipe turns that off. `rtk exec` does not exist, and `rtk read` takes no line range (`--start-line`, `--end-line`): read part of a file with `sed -n '120,180p' file`.";

const probeTimeoutMs = 5000;
const maxInputTokensWithinAgentOutputCap = 7500;

async function execWithDeadline(
  command: string[],
  input?: string,
  cwd?: string,
) {
  const { stdout, code } = await run(command, {
    input,
    cwd,
    timeoutMs: probeTimeoutMs,
  });
  return { text: stdout.toString().trim(), code };
}

interface RtkExecutable {
  executable: string;
  version: string;
  source: "managed" | "path";
}

const defaultInstallTimeoutMs = 300_000;

function installationFailure(error: unknown, abort: AbortSignal, deadline: AbortSignal): RtkStatus["error"] {
  if (abort.aborted) return { code: "cancelled" };
  if (deadline.aborted) return { code: "network", detail: "Installation timed out" };
  if (error instanceof RtkInstallError)
    return { code: error.code, detail: error.message === error.code ? undefined : error.message };
  return { code: "network", detail: error instanceof Error ? error.message : String(error) };
}

const readTextOrEmpty = (path: string) =>
  readFile(path, "utf8").catch(() => "");

export function filteredByDay(path: string, cwd?: string) {
  try {
    const db = new Database(path, { readonly: true });
    try {
      const rows = db
        .query(
          `SELECT substr(timestamp,1,10) AS day, sum(input_tokens) AS input, sum(saved_tokens) AS saved
           FROM commands WHERE input_tokens <= ${maxInputTokensWithinAgentOutputCap}
             AND rtk_cmd NOT LIKE 'rtk read%' AND rtk_cmd NOT LIKE 'rtk bypass%'
             AND rtk_cmd NOT LIKE 'rtk proxy%' AND rtk_cmd NOT LIKE 'rtk:passthrough%'
             AND rtk_cmd NOT LIKE 'rtk fallback%'
             AND (?1 IS NULL OR project_path = ?1 OR substr(project_path, 1, length(?1) + 1) = ?1 || '/')
           GROUP BY day`,
        )
        .all(cwd ?? null) as { day: string; input: number; saved: number }[];
      return new Map(rows.map((row) => [row.day, row]));
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

async function hasRtkHook(
  settingsPath: string,
  hooksIn: (settings: any) => any[],
) {
  try {
    const settings = JSON.parse((await readTextOrEmpty(settingsPath)) || "{}");
    return hooksIn(settings).some((hook: any) =>
      /\brtk\b/.test(hook.command || ""),
    );
  } catch {
    return false;
  }
}

const rtkDetectors: Record<
  EngineId,
  (engineHome: string, cwd: string) => Promise<boolean>
> = {
  claude: (engineHome) =>
    hasRtkHook(join(engineHome, "settings.json"), (settings) =>
      (settings.hooks?.PreToolUse || []).flatMap(
        (matcher: any) => matcher.hooks || [],
      ),
    ),
  codex: async (engineHome) =>
    /\bRTK\.md\b/.test(await readTextOrEmpty(join(engineHome, "AGENTS.md"))),
  cursor: (engineHome) =>
    hasRtkHook(
      join(engineHome, "hooks.json"),
      (settings) => settings.hooks?.preToolUse || [],
    ),
  antigravity: async (engineHome, cwd) => {
    const found = await Promise.all(
      [
        join(cwd, ".agents/rules/antigravity-rtk-rules.md"),
        join(cwd, ".agents/plugins/rtk/hooks.json"),
        join(engineHome, "config/plugins/rtk/hooks.json"),
      ].map(readTextOrEmpty),
    );
    return found.some(Boolean);
  },
};

function reportedDays(
  daily: unknown,
  filtered: ReturnType<typeof filteredByDay>,
): RtkDay[] {
  if (!Array.isArray(daily)) return [];
  return daily
    .filter((day: any) => /^\d{4}-\d{2}-\d{2}$/.test(day.date))
    .map((day: any) => ({
      day: day.date,
      commands: Number(day.commands) || 0,
      inputTokens: Number(day.input_tokens) || 0,
      outputTokens: Number(day.output_tokens) || 0,
      tokens: Number(day.saved_tokens) || 0,
      percent: Number(day.savings_pct) || 0,
      ...(filtered && {
        filteredInputTokens: filtered.get(day.date)?.input ?? 0,
        filteredSavedTokens: filtered.get(day.date)?.saved ?? 0,
      }),
    }));
}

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
    return rtkDetectors[engine]?.(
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
    const savings = found && (await this.savings(found.executable));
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
    const [savings, project] = await Promise.all([
      this.savings(found.executable, undefined, true),
      this.savings(found.executable, cwd, true),
    ]);
    return { savings, project };
  }

  private historyPath() {
    if (this.options.home)
      return join(this.options.home, ".local/share/rtk/history.db");
    const data =
      process.platform === "darwin"
        ? join(homedir(), "Library/Application Support")
        : process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
    return join(data, "rtk/history.db");
  }

  private async savings(
    executable: string,
    cwd?: string,
    withHistory = false,
  ): Promise<RtkSavings | undefined> {
    try {
      const filtered = withHistory
        ? filteredByDay(this.historyPath(), cwd)
        : undefined;
      const historyArgs = withHistory
        ? ["--all", ...(cwd ? ["-p"] : []), "--daily"]
        : [];
      const result = await execWithDeadline(
        [executable, "gain", ...historyArgs, "--format", "json"],
        undefined,
        cwd,
      );
      if (result.code !== 0) return undefined;
      const { summary, daily } = JSON.parse(result.text);
      if (!Number.isFinite(summary?.total_saved) || summary.total_saved < 0)
        return undefined;
      return {
        tokens: Number(summary.total_saved),
        percent: Math.round(Number(summary.avg_savings_pct) || 0),
        ...(withHistory ? { daily: reportedDays(daily, filtered) } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async prepare(options: SessionOptions, engine: EngineId) {
    try {
      if (!this.enabled) return;
      const found = await this.detect();
      if (!found) return;
      if (found.source === "managed") options.rtkDirectory = dirname(found.executable);
      if (!(await this.configured(engine, options.cwd))) {
        if (engine === "claude") options.rtk = found.executable;
        else options.instructions += "\n\n" + prefixCommandsInstruction;
      }
      options.instructions += "\n\n" + filteringHabitsInstruction;
    } catch {}
  }

  async initCommand(engine: EngineId): Promise<string[]> {
    const found = await this.detect();
    if (!found) throw new Error(t("rtk.notInstalled"));
    if (found.source === "managed") throw new Error(t("rtk.configureRequiresPath"));
    return [found.executable, "init", ...agentManifest(engine).rtkInitArgs];
  }
}

export const claudeHook =
  (executable: string): HookCallback =>
  async (event) => {
    try {
      if (event.hook_event_name !== "PreToolUse" || event.tool_name !== "Bash")
        return {};
      const input = event.tool_input as Record<string, unknown>;
      const { text } = await execWithDeadline(
        [executable, "hook", "claude"],
        JSON.stringify(event),
        event.cwd || undefined,
      );
      const command =
        text && JSON.parse(text).hookSpecificOutput?.updatedInput?.command;
      if (typeof command !== "string" || !command || command === input.command)
        return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          updatedInput: { ...input, command },
        },
      };
    } catch {
      return {};
    }
  };
