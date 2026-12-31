import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { registryEngineId } from "../../../domain/types";
import type {
  InstalledRegistryAgent,
  RegistryAgent,
  RegistryBinaryTarget,
} from "../../../domain/agent-registry";
import { downloadVerified } from "../../process/verified-download";
import { run } from "../../process/process";
import { stateDirectory } from "../../storage/store";
import { chooseLaunch, platformTarget, type RegistryLaunch } from "./catalog";
import type { ConnectorCandidate } from "./local-connectors";

export interface RegistryInstallationOptions {
  directory?: string;
  fetch?: typeof fetch;
  platform?: string;
  arch?: string;
  maxDownloadBytes?: number;
}

const installRecordFile = "install.json";
const stagingPrefix = ".staging-";
const extractTimeoutMs = 120_000;
const defaultMaxDownloadBytes = 512 * 1024 * 1024;
const tarSuffixes = [".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz", ".tar"];

export class UnsupportedRegistryPlatformError extends Error {}

function readInstallRecord(file: string): InstalledRegistryAgent | undefined {
  try {
    const record = JSON.parse(readFileSync(file, "utf8"));
    return typeof record?.id === "string" && typeof record?.command === "string"
      ? record
      : undefined;
  } catch {
    return undefined;
  }
}

function archiveKind(url: string) {
  const name = new URL(url).pathname.toLowerCase();
  if (tarSuffixes.some((suffix) => name.endsWith(suffix))) return "tar" as const;
  if (name.endsWith(".zip")) return "zip" as const;
  return "raw" as const;
}

async function extractArchive(archive: string, kind: "tar" | "zip", destination: string, signal: AbortSignal) {
  const command =
    kind === "tar"
      ? ["tar", "-xf", archive, "-C", destination, "--no-same-owner"]
      : ["unzip", "-q", "-o", archive, "-d", destination];
  const extraction = await run(command, { timeoutMs: extractTimeoutMs, signal });
  if (extraction.code !== 0 || extraction.timedOut)
    throw new Error(`${command[0]}: ${extraction.stderr.trim() || `exit ${extraction.code}`}`);
}

async function resolveCommandInside(directory: string, command: string) {
  const root = await realpath(directory);
  const resolved = await realpath(join(directory, command));
  if (!resolved.startsWith(root + sep)) throw new Error(`Command escapes the agent folder: ${command}`);
  if (!(await stat(resolved)).isFile()) throw new Error(`Command is not a file: ${command}`);
  await chmod(resolved, 0o755);
  return resolved;
}

function packageCommand(launch: Extract<RegistryLaunch, { kind: "npx" | "uvx" }>) {
  if (launch.kind === "npx")
    return { command: "npx", args: ["-y", launch.runner.package, ...launch.runner.args] };
  return { command: "uvx", args: [launch.runner.package.replace("==", "@"), ...launch.runner.args] };
}

interface InstallDirectories {
  staging: string;
  versionDirectory: string;
}

export class RegistryInstallation {
  readonly directory: string;

  constructor(private readonly options: RegistryInstallationOptions = {}) {
    this.directory = options.directory ?? join(stateDirectory(), "agents");
  }

  listInstalled(): InstalledRegistryAgent[] {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory)
      .filter((name) => !name.startsWith("."))
      .sort()
      .flatMap((name) => readInstallRecord(join(this.directory, name, installRecordFile)) ?? []);
  }

  launchFor(agent: ConnectorCandidate) {
    if (agent.local) return { kind: "binary" as const, local: agent.local };
    return chooseLaunch(
      agent,
      platformTarget(this.options.platform ?? process.platform, this.options.arch ?? process.arch),
    );
  }

  async install(agent: ConnectorCandidate, signal: AbortSignal): Promise<InstalledRegistryAgent> {
    const launch = this.launchFor(agent);
    if (!launch) throw new UnsupportedRegistryPlatformError(agent.id);
    const agentDirectory = join(this.directory, agent.id);
    await mkdir(agentDirectory, { recursive: true, mode: 0o700 });
    const staging = join(agentDirectory, `${stagingPrefix}${randomUUID()}`);
    await mkdir(staging, { mode: 0o700 });
    try {
      const versionDirectory = join(agentDirectory, encodeURIComponent(agent.version));
      let installed: InstalledRegistryAgent;
      if ("local" in launch) installed = this.describeInstall(agent, "binary", launch.local);
      else if (launch.kind === "binary")
        installed = await this.installBinary(agent, launch.target, { staging, versionDirectory }, signal);
      else installed = this.describeInstall(agent, launch.kind, { ...packageCommand(launch), env: launch.runner.env });
      signal.throwIfAborted();
      await this.activate(agentDirectory, staging, versionDirectory, installed);
      return installed;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async remove(registryAgentId: string) {
    const agentDirectory = join(this.directory, registryAgentId);
    if (dirname(agentDirectory) !== this.directory) throw new Error(registryAgentId);
    await rm(agentDirectory, { recursive: true, force: true });
  }

  private async installBinary(
    agent: RegistryAgent,
    target: RegistryBinaryTarget,
    { staging, versionDirectory }: InstallDirectories,
    signal: AbortSignal,
  ) {
    const kind = archiveKind(target.archive);
    const unpacked = join(staging, "files");
    await mkdir(unpacked, { mode: 0o700 });
    const download = kind === "raw" ? join(unpacked, target.cmd) : join(staging, "download");
    await mkdir(dirname(download), { recursive: true });
    const sha256 = await downloadVerified({
      url: target.archive,
      destination: download,
      sha256: target.sha256,
      maxBytes: this.options.maxDownloadBytes ?? defaultMaxDownloadBytes,
      signal,
      fetch: this.options.fetch,
    });
    if (kind !== "raw") await extractArchive(download, kind, unpacked, signal);
    await resolveCommandInside(unpacked, target.cmd);
    return this.describeInstall(agent, "binary", {
      command: join(versionDirectory, target.cmd),
      args: target.args,
      env: target.env,
      sha256,
    });
  }

  private describeInstall(
    agent: RegistryAgent,
    distribution: InstalledRegistryAgent["distribution"],
    launch: { command: string; args: string[]; env: Record<string, string>; sha256?: string },
  ): InstalledRegistryAgent {
    return {
      id: agent.id,
      engine: registryEngineId(agent.id),
      name: agent.name,
      version: agent.version,
      description: agent.description,
      authors: agent.authors,
      homepage: agent.website ?? agent.repository ?? "",
      distribution,
      ...launch,
      installedAt: new Date().toISOString(),
    };
  }

  private async activate(
    agentDirectory: string,
    staging: string,
    versionDirectory: string,
    installed: InstalledRegistryAgent,
  ) {
    const unpacked = join(staging, "files");
    const hasArchive = existsSync(unpacked);
    if (hasArchive) {
      await rm(versionDirectory, { recursive: true, force: true });
      await rename(unpacked, versionDirectory);
    }
    const pendingRecord = join(staging, installRecordFile);
    await writeFile(pendingRecord, JSON.stringify(installed, null, 2), { mode: 0o600 });
    await rename(pendingRecord, join(agentDirectory, installRecordFile));
    const keep = new Set([installRecordFile, basename(versionDirectory), basename(staging)]);
    for (const entry of await readdir(agentDirectory))
      if (!keep.has(entry) && !entry.startsWith(stagingPrefix))
        await rm(join(agentDirectory, entry), { recursive: true, force: true });
    if (!hasArchive)
      await rm(versionDirectory, { recursive: true, force: true });
  }
}
