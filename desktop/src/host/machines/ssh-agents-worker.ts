import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "../../../../src/adapters/process/process";
import { rtkDetectors } from "../../../../src/adapters/rtk/engine-configuration";
import {
  installRtkExecutable,
  probeRtkVersion,
  rtkAssetName,
  RtkInstallError,
} from "../../../../src/adapters/rtk/installation";
import { toolFailureDetail } from "../../../../src/domain/tool-diagnostics";
import { sendReply, type InputLines } from "./worker-io";
import type { AgentProgram, MachineRequest, RtkSetup } from "./requests";

type InstallRequest = Extract<MachineRequest, { action: "installAgent" }>;
type RtkRequest = Extract<MachineRequest, { action: "installRtk" }>;
const VERSION_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 8_000;
const MAX_STATUS_OUTPUT_BYTES = 8 * 1024;
const RTK_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const RTK_INIT_TIMEOUT_MS = 30_000;
const RTK_PROGRAM = ".local/bin/rtk";
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const MAX_INSTALL_OUTPUT_BYTES = 64 * 1024;
const FAILURE_DETAIL_LENGTH = 500;

interface PrintedSignIn {
  output: string;
  diagnostics: string;
  code: number;
}

interface InstalledAgent {
  engine: string;
  installed: boolean;
  executable?: string;
  version?: string;
  signIn?: PrintedSignIn;
}

async function readInstalledAgent({ engine, binary }: AgentProgram, path?: string): Promise<InstalledAgent> {
  const executable = Bun.which(binary, { PATH: path });
  if (!executable) return { engine, installed: false };
  const reply = await run([executable, "--version"], {
    timeoutMs: VERSION_TIMEOUT_MS,
  }).catch(() => undefined);
  const version = reply?.stdout.toString().match(/\d+(?:\.\d+)+/)?.[0];
  return { engine, installed: true, executable, version };
}

async function readSignIn(executable: string, statusArgs: string[], path?: string): Promise<PrintedSignIn | undefined> {
  const reply = await run([executable, ...statusArgs], {
    env: { PATH: path },
    timeoutMs: STATUS_TIMEOUT_MS,
    maxOutput: MAX_STATUS_OUTPUT_BYTES,
  }).catch(() => undefined);
  if (!reply || reply.timedOut || reply.truncated) return;
  return { output: reply.stdout.toString(), diagnostics: reply.stderr, code: reply.code };
}

async function describeInstalledAgent(agent: AgentProgram, path?: string) {
  const { engine, installed, version, executable } = await readInstalledAgent(agent, path);
  const signIn = executable && agent.statusArgs
    ? await readSignIn(executable, agent.statusArgs, path)
    : undefined;
  return { engine, installed, version, ...(signIn ? { signIn } : {}) };
}

async function findWorkingRtk(path?: string) {
  const executable = Bun.which("rtk", { PATH: path });
  const version = executable
    ? await probeRtkVersion(executable).catch(() => undefined)
    : undefined;
  return executable && version ? { executable, version } : undefined;
}

function isRtkConfigured(engine: string, configDirectory: string, home: string) {
  const isConfigured = rtkDetectors[engine as keyof typeof rtkDetectors];
  return isConfigured ? isConfigured(join(home, configDirectory), home) : false;
}

async function readRtk(agents: AgentProgram[], path: string | undefined, home: string) {
  const version = (await findWorkingRtk(path))?.version;
  if (!version) return { installed: false };
  const configured: string[] = [];
  for (const { engine, configDirectory } of agents)
    if (configDirectory && (await isRtkConfigured(engine, configDirectory, home))) configured.push(engine);
  return { installed: true, version, configured };
}

export async function inspectAgents(agents: AgentProgram[], path = process.env.PATH, home = homedir()) {
  const [found, rtk] = await Promise.all([
    Promise.all(agents.map((agent) => describeInstalledAgent(agent, path))),
    readRtk(agents, path, home),
  ]);
  return { hasNpm: !!Bun.which("npm", { PATH: path }), rtk, agents: found };
}

interface InstallerRun {
  path?: string;
  signal?: AbortSignal;
}

function runInstaller(command: string[], { path, signal }: InstallerRun) {
  return run(command, {
    signal,
    env: { CODEX_NON_INTERACTIVE: "1", PATH: path },
    timeoutMs: INSTALL_TIMEOUT_MS,
    maxOutput: MAX_INSTALL_OUTPUT_BYTES,
    keep: "tail",
  });
}

export function chooseInstallCommand({ install, installWithoutNpm }: Pick<InstallRequest, "install" | "installWithoutNpm">, path?: string) {
  const usesNpm = install.startsWith("npm ") && !!Bun.which("npm", { PATH: path });
  return ["sh", "-c", usesNpm ? install : (installWithoutNpm ?? install)];
}

async function updateOrInstall(request: InstallRequest, previous: InstalledAgent, installer: InstallerRun) {
  const { agent } = request;
  const installCommand = chooseInstallCommand(request, installer.path);
  if (!previous.executable) return runInstaller(installCommand, installer);
  const update = await runInstaller([previous.executable, "update"], installer);
  if (update.timedOut) return update;
  const updated = await readInstalledAgent(agent, installer.path);
  const didUpdate = update.code === 0 && updated.version !== previous.version;
  return didUpdate ? update : runInstaller(installCommand, installer);
}

export async function installAgent(request: InstallRequest, path = process.env.PATH, signal?: AbortSignal) {
  const previous = await readInstalledAgent(request.agent, path);
  const reply = await updateOrInstall(request, previous, { path, signal });
  if (reply.timedOut) return { problem: "timeout" };
  if (reply.code !== 0)
    return {
      problem: "command",
      detail: toolFailureDetail(reply.stderr || reply.stdout.toString())?.slice(-FAILURE_DETAIL_LENGTH),
    };
  const installed = await readInstalledAgent(request.agent, path);
  if (!installed.executable) return { problem: "notFound" };
  return {
    installed: true,
    version: installed.version,
    ...(previous.installed ? { previousVersion: previous.version ?? "" } : {}),
  };
}

interface RtkMachine {
  path?: string;
  home?: string;
  signal?: AbortSignal;
}

async function downloadRtk(home: string, signal?: AbortSignal) {
  const asset = rtkAssetName(process.platform, process.arch);
  if (!asset) throw new RtkInstallError("unsupported");
  const destination = join(home, RTK_PROGRAM);
  const deadline = AbortSignal.timeout(RTK_DOWNLOAD_TIMEOUT_MS);
  await installRtkExecutable({
    asset,
    destination,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    options: {},
    onProgress: () => {},
  });
  return destination;
}

async function configureRtkForAgent(rtk: string, setup: RtkSetup, path: string | undefined, home: string) {
  const { engine, binary, configDirectory, initArgs } = setup;
  if (!initArgs.length || !Bun.which(binary, { PATH: path })) return "skipped";
  if (await isRtkConfigured(engine, configDirectory, home)) return "configured";
  const reply = await run([rtk, "init", ...initArgs], {
    cwd: home,
    env: { PATH: path, HOME: home, RTK_TELEMETRY_DISABLED: "1" },
    timeoutMs: RTK_INIT_TIMEOUT_MS,
    maxOutput: MAX_INSTALL_OUTPUT_BYTES,
  }).catch(() => undefined);
  const isConfigured = reply?.code === 0 && (await isRtkConfigured(engine, configDirectory, home));
  return isConfigured ? "configured" : "failed";
}

export async function installRtk({ setups }: RtkRequest, machine: RtkMachine = {}) {
  const { path = process.env.PATH, home = homedir(), signal } = machine;
  let rtk: string;
  try {
    rtk = (await findWorkingRtk(path))?.executable ?? (await downloadRtk(home, signal));
  } catch (failure) {
    const detail = failure instanceof Error ? failure.message : String(failure);
    return { problem: "download", detail: detail.slice(-FAILURE_DETAIL_LENGTH) };
  }
  const version = await probeRtkVersion(rtk).catch(() => undefined);
  if (!version) return { problem: "notFound" };
  const configured: string[] = [];
  const unconfigured: string[] = [];
  for (const setup of setups) {
    const outcome = await configureRtkForAgent(rtk, setup, path, home);
    if (outcome === "configured") configured.push(setup.engine);
    if (outcome === "failed") unconfigured.push(setup.engine);
  }
  return { installed: true, version, configured, unconfigured };
}

function abortWhenDisconnected(lines: InputLines) {
  const disconnection = new AbortController();
  void lines.next().then(
    () => disconnection.abort(),
    () => disconnection.abort(),
  );
  return disconnection.signal;
}

export async function serveMachine(lines: InputLines) {
  const request = JSON.parse((await lines.next()).value) as MachineRequest;
  if (request.action === "agents") return sendReply(await inspectAgents(request.agents));
  if (request.action === "installRtk")
    return sendReply(await installRtk(request, { signal: abortWhenDisconnected(lines) }));
  if (request.action !== "installAgent") throw new Error("Invalid agent request");
  await sendReply(await installAgent(request, process.env.PATH, abortWhenDisconnected(lines)));
}
