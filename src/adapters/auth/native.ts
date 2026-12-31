import { inspectAcpModels } from "../engines/acp-inspection";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { accountDirectory, accountEnvironment } from "../engines/account-environment";
import { isAccountEngine, isNativeAcpEngine, providerEngine, isRegistryEngine, type EngineId } from "../../domain/types";
import { t } from "../../i18n/core";
import { agentManifest, nativeAcpArguments } from "../engines/manifest";
import { authStatusParser, readCodexAccount, type AuthStatusParser } from "./native-status-parsers";

export { parsePrintedAuthStatus, type PrintedAuthStatus } from "./native-status-parsers";

export interface NativeLoginCommand {
  command: string;
  args: string[];
}

export interface NativeAuthStatus {
  authenticated?: boolean;
  auth: string;
  identity?: string;
  plan?: string;
}

export function loginCommand(
  engine: EngineId,
  executable = Bun.which(agentManifest(engine).binary) || agentManifest(engine).binary,
): NativeLoginCommand {
  return {
    command: executable,
    args: agentManifest(engine).loginArgs,
  };
}

export function loginHint(engine: EngineId) {
  return `cb login ${engine}`;
}

function unprobedAuthStatus(engine: EngineId): NativeAuthStatus | undefined {
  const provider = providerEngine(engine);
  if (isRegistryEngine(provider)) return { auth: t("acp.registryAuth", { name: agentManifest(provider).name }) };
  if (provider === "opencode") return { auth: t("auth.official", { name: "opencode" }) };
}

const unavailableStatus = (engine: EngineId): NativeAuthStatus => ({
  auth: t("auth.statusUnavailable", { name: agentManifest(engine).name }),
});

interface StatusProbe {
  executable: string;
  statusArgs: string[];
  parser: AuthStatusParser;
  cwd?: string;
}

async function probeAuthStatus(
  engine: EngineId,
  { executable, statusArgs, parser, cwd }: StatusProbe,
): Promise<NativeAuthStatus> {
  const statusProcess = Bun.spawn([executable, ...statusArgs], {
    cwd,
    env: accountEnvironment(engine),
    stdin: "ignore",
    stdout: "pipe",
    stderr: parser.ignoreStandardError ? "ignore" : "pipe",
    timeout: 8000,
    killSignal: "SIGKILL",
  });
  const [output, diagnostics, code] = await Promise.all([
    new Response(statusProcess.stdout).text(),
    statusProcess.stderr ? new Response(statusProcess.stderr).text() : "",
    statusProcess.exited,
  ]);
  if (statusProcess.signalCode === "SIGKILL") return unavailableStatus(engine);
  const status = parser.parse(output, diagnostics, code);
  return providerEngine(engine) === "codex" && status.authenticated
    ? { ...status, ...(await readCodexAccount(engine)) }
    : status;
}

export async function nativeAuthStatus(
  engine: EngineId,
  executable: string,
  cwd?: string,
): Promise<NativeAuthStatus> {
  const unprobed = unprobedAuthStatus(engine);
  if (unprobed) return unprobed;
  const statusArgs = agentManifest(engine).statusArgs;
  const parser = authStatusParser(engine);
  if (!statusArgs || !parser) return { auth: t("auth.agyVerified") };
  if (isAccountEngine(engine) && !existsSync(accountDirectory(engine)))
    return { authenticated: false, ...unavailableStatus(engine) };
  try {
    return await probeAuthStatus(engine, { executable, statusArgs, parser, cwd });
  } catch {
    return { auth: t("auth.native", { name: agentManifest(engine).name }) };
  }
}

export type LoginExecutor = (command: NativeLoginCommand) => Promise<number>;

const spawnLoginCommand = (command: NativeLoginCommand, engine: EngineId) =>
  new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      stdio: "inherit",
      env: accountEnvironment(engine),
      shell: false,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      resolve(code ?? (signal === "SIGINT" ? 130 : 1)),
    );
  });

function loginFailure(engine: EngineId, code: number) {
  return new Error(
    code === 130
      ? t("auth.cancelled")
      : t("auth.incomplete", {
          name: agentManifest(engine).name,
          command: loginHint(engine),
        }),
  );
}

async function assertLoginConfirmed(
  engine: EngineId,
  command: NativeLoginCommand,
  isSimulated: boolean,
) {
  const unconfirmed = () => new Error(t("auth.unconfirmed", { command: loginHint(engine) }));
  if (isNativeAcpEngine(engine)) {
    const runner = command.args[0] === "-y" ? command.args.slice(0, 2) : [];
    const args = [...runner, ...nativeAcpArguments[engine]];
    const models = await inspectAcpModels(command.command, args).catch(() => undefined);
    if (!models?.length) throw unconfirmed();
  } else if (!isSimulated) {
    const status = await nativeAuthStatus(engine, command.command);
    if (status.authenticated === false) throw unconfirmed();
  }
}

export async function runNativeLogin(
  engine: EngineId,
  options: {
    execute?: LoginExecutor;
    executable?: string;
  } = {},
) {
  if (!options.execute && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error(t("auth.openTerminal", { command: loginHint(engine) }));
  const native = options.executable || Bun.which(agentManifest(engine).binary);
  if (!native && !options.execute)
    throw new Error(t("auth.notInstalled", { name: agentManifest(engine).name }));
  const command = loginCommand(engine, native || agentManifest(engine).binary);
  const code = await (options.execute ? options.execute(command) : spawnLoginCommand(command, engine));
  if (code !== 0) throw loginFailure(engine, code as number);
  await assertLoginConfirmed(engine, command, !!options.execute);
}
