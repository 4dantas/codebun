import type { RtkStatus, RtkSavingsReport, RtkDay, RtkSavings } from "../../domain/rtk";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { Database } from "bun:sqlite";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { t } from "../../i18n/core";
import type { ManagedTool } from "../../ports/managed-tool";
import type { Preferences } from "../../ports/persistence";
import { engines, type EngineId, type SessionOptions } from "../../domain/types";
import { manifestField, resolveEngineHome } from "../engines/manifest";
import { run } from "../process/process";

export interface RtkOptions {
  executable?: string | null;
  home?: string;
}


export const rtkInitArgs: Record<EngineId, string[]> =
  manifestField("rtkInitArgs");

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

const versionByExecutable = new Map<string, string>();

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

  async detect(): Promise<{ executable: string; version: string } | undefined> {
    const executable =
      this.options.executable === undefined
        ? Bun.which("rtk")
        : this.options.executable;
    if (!executable) return undefined;
    let version = versionByExecutable.get(executable);
    if (!version)
      try {
        const [named, rewrite] = await Promise.all([
          execWithDeadline([executable, "--version"]),
          execWithDeadline([executable, "rewrite", "--help"]),
        ]);
        version = /\d+\.\d+\S*/.exec(named.text)?.[0];
        if (!version || rewrite.code !== 0) return undefined;
        versionByExecutable.set(executable, version);
      } catch {
        return undefined;
      }
    return { executable, version };
  }

  async configured(engine: EngineId, cwd: string): Promise<boolean> {
    return rtkDetectors[engine](
      resolveEngineHome(engine, this.options.home),
      cwd,
    );
  }

  async status(cwd: string): Promise<RtkStatus> {
    const [found, ...configured] = await Promise.all([
      this.detect(),
      ...engines.map((engine) => this.configured(engine, cwd)),
    ]);
    const savings = found && (await this.savings(found.executable));
    return {
      available: !!found,
      version: found?.version,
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
    return [found.executable, "init", ...rtkInitArgs[engine]];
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
