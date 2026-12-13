import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { join } from "node:path";
import { trackAgentProcess } from "../../ports/agent-processes";

const AGENT_SLICE = "app-codebun.slice";
const AGENT_UNIT_PREFIX = "codebun-agent-";
const SHORT_DIRECTORY_PREFIX = "cb-";
const MAX_TEMPORARY_PATH_BYTES = 52;
const TEMPORARY_SUFFIX_LENGTH = 6;
const AGENT_CPU_WEIGHT = 10;
const STOP_TIMEOUT_SECONDS = 5;
const SYSTEMCTL_TIMEOUT_MS = 5000;
const GIBIBYTE = 1024 ** 3;
const THROTTLE_HEADROOM_BYTES = 6 * GIBIBYTE;
const KILL_HEADROOM_BYTES = 4 * GIBIBYTE;
const SCOPE_DISABLED_VALUE = "0";

export interface ScopedCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  release(): void;
}

export interface ScopedSpawnRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

let areScopesAvailable: boolean | undefined;
let nextScopeNumber = 0;
const unfinishedScopes = new Map<string, string>();

export function agentTemporaryRoot() {
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cacheHome, "codebun", "agent-tmp");
}

function shortTemporaryRoot() {
  return join("/tmp", `codebun-${process.getuid!()}-agents`);
}

function isPrivateDirectory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry?.isDirectory() && entry.uid === process.getuid!() && (entry.mode & 0o077) === 0;
}

export function createAgentTemporaryDirectory(root = agentTemporaryRoot()) {
  const prefix = `${SHORT_DIRECTORY_PREFIX}${process.pid}-`;
  const needsShortPath = Buffer.byteLength(join(root, prefix)) + TEMPORARY_SUFFIX_LENGTH > MAX_TEMPORARY_PATH_BYTES;
  const directory = needsShortPath ? shortTemporaryRoot() : root;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (needsShortPath && !isPrivateDirectory(directory))
    return mkdtempSync(join("/tmp", prefix));
  return mkdtempSync(join(directory, prefix));
}

export function agentSliceMemoryLimits(totalBytes: number, hasSwap: boolean) {
  return {
    high: hasSwap
      ? String(Math.max(totalBytes - THROTTLE_HEADROOM_BYTES, Math.floor(totalBytes / 2)))
      : "infinity",
    max: String(Math.max(totalBytes - KILL_HEADROOM_BYTES, Math.floor(totalBytes * 0.75))),
  };
}

export function ownerOfAgentScope(scopeName: string): number | undefined {
  const owner = scopeName.match(/^(?:codebun-agent|cb)-(\d+)-/)?.[1];
  return owner === undefined ? undefined : Number(owner);
}

function runSystemctl(systemctlArguments: string[]) {
  return spawnSync("systemctl", ["--user", ...systemctlArguments], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: SYSTEMCTL_TIMEOUT_MS,
  });
}

function hasSwap() {
  try {
    return /^SwapTotal:\s+[1-9]/m.test(readFileSync("/proc/meminfo", "utf8"));
  } catch {
    return false;
  }
}

function limitAgentSlice() {
  const memory = agentSliceMemoryLimits(totalmem(), hasSwap());
  const limited = runSystemctl([
    "set-property",
    "--runtime",
    AGENT_SLICE,
    `CPUWeight=${AGENT_CPU_WEIGHT}`,
    `MemoryHigh=${memory.high}`,
    `MemoryMax=${memory.max}`,
  ]);
  return limited.status === 0;
}

function isOwnerGone(scopeName: string) {
  const owner = ownerOfAgentScope(scopeName);
  return owner !== undefined && !existsSync(`/proc/${owner}`);
}

function listAgentUnits() {
  const listed = runSystemctl(["list-units", "--plain", "--no-legend", "--all", `${AGENT_UNIT_PREFIX}*.scope`]);
  return (listed.stdout ?? "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((unit) => unit.startsWith(AGENT_UNIT_PREFIX));
}

function removeTemporaryDirectory(directory: string) {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}

function stopAbandonedAgentScopes() {
  const abandonedUnits = listAgentUnits().filter(isOwnerGone);
  if (abandonedUnits.length) runSystemctl(["stop", "--no-block", ...abandonedUnits]);
  const shortRoot = shortTemporaryRoot();
  const roots = [agentTemporaryRoot()];
  if (isPrivateDirectory(shortRoot)) roots.push(shortRoot);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const scopeName of readdirSync(root).filter(isOwnerGone))
      removeTemporaryDirectory(join(root, scopeName));
  }
}

function stopUnfinishedAgentScopes() {
  if (!unfinishedScopes.size) return;
  runSystemctl(["stop", "--no-block", ...unfinishedScopes.keys()]);
  for (const temporaryDirectory of unfinishedScopes.values()) removeTemporaryDirectory(temporaryDirectory);
}

export function agentScopesAvailable() {
  if (areScopesAvailable !== undefined) return areScopesAvailable;
  areScopesAvailable =
    process.platform === "linux" &&
    process.env.CODEBUN_AGENT_SCOPE !== SCOPE_DISABLED_VALUE &&
    limitAgentSlice() &&
    canRunInAgentScope();
  if (areScopesAvailable) {
    stopAbandonedAgentScopes();
    process.once("exit", stopUnfinishedAgentScopes);
  }
  return areScopesAvailable;
}

function stopAgentScope(unit: string, temporaryDirectory: string) {
  const finishScope = () => {
    unfinishedScopes.delete(unit);
    removeTemporaryDirectory(temporaryDirectory);
  };
  const stopping = spawn("systemctl", ["--user", "stop", unit], { stdio: "ignore" });
  stopping.once("close", finishScope);
  stopping.once("error", finishScope);
  stopping.unref();
}

function systemdRunArguments(unit: string) {
  return [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--expand-environment=no",
    `--slice=${AGENT_SLICE}`,
    `--unit=${unit}`,
    "--property",
    `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
    "--",
  ];
}

function canRunInAgentScope() {
  const probe = spawnSync("systemd-run", [...systemdRunArguments(`${uniqueScopeName()}.scope`), "true"], {
    stdio: "ignore",
    timeout: SYSTEMCTL_TIMEOUT_MS,
  });
  return probe.status === 0;
}

function uniqueScopeName() {
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  return `${AGENT_UNIT_PREFIX}${process.pid}-${++nextScopeNumber}-${randomSuffix}`;
}

export function scopeAgentCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): ScopedCommand {
  if (!agentScopesAvailable()) return { command, args, env, release: () => {} };
  const scopeName = uniqueScopeName();
  const unit = `${scopeName}.scope`;
  const temporaryDirectory = createAgentTemporaryDirectory();
  unfinishedScopes.set(unit, temporaryDirectory);
  let isReleased = false;
  return {
    command: "systemd-run",
    args: [...systemdRunArguments(unit), command, ...args],
    env: { ...env, TMPDIR: temporaryDirectory },
    release() {
      if (isReleased) return;
      isReleased = true;
      stopAgentScope(unit, temporaryDirectory);
    },
  };
}

export function releaseScopeWhenGone(child: ChildProcess, scoped: ScopedCommand) {
  trackAgentProcess(child);
  child.once("exit", scoped.release);
  child.on("error", () => {
    if (child.pid === undefined) scoped.release();
  });
}

export function spawnScopedProcess(request: ScopedSpawnRequest): ChildProcess {
  const scoped = scopeAgentCommand(request.command, request.args, request.env);
  const child = spawn(scoped.command, scoped.args, {
    cwd: request.cwd,
    env: scoped.env,
    signal: request.signal,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  releaseScopeWhenGone(child, scoped);
  return child;
}
