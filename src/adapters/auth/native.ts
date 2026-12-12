import { spawn } from "node:child_process";
import { isBuiltinEngine, type BuiltinEngineId, type EngineId } from "../../domain/types";
import { t } from "../../i18n/core";
import { agentManifests, agentManifest } from "../engines/manifest";

export interface NativeLoginCommand {
  command: string;
  args: string[];
}

export interface NativeAuthStatus {
  authenticated?: boolean;
  auth: string;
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

const claudeSubscriptions = new Map([
  ["max", "Max"],
  ["pro", "Pro"],
  ["team", "Team"],
  ["enterprise", "Enterprise"],
]);

function cursorAuthStatus(printed: string, code: number): NativeAuthStatus {
  const loggedOut = /\bnot logged in\b/i.test(printed);
  const loggedIn =
    code === 0 && /\b(?:logged in|authenticated)\b/i.test(printed);
  const authenticated = loggedOut ? false : loggedIn ? true : undefined;
  const messageKey =
    authenticated === undefined
      ? "auth.statusUnavailable"
      : authenticated
        ? "auth.nativeActive"
        : "auth.nativeRequired";
  return { authenticated, auth: t(messageKey, { name: agentManifests.cursor.name }) };
}

function codexAuthStatus(printed: string, code: number): NativeAuthStatus {
  if (code === 0)
    return {
      authenticated: true,
      auth: t("auth.nativeActive", { name: agentManifests.codex.name }),
    };
  if (/\bnot logged in\b/i.test(printed))
    return {
      authenticated: false,
      auth: t("auth.nativeRequired", { name: agentManifests.codex.name }),
    };
  return { auth: t("auth.statusUnavailable", { name: agentManifests.codex.name }) };
}

function claudePlanLabel(status: any) {
  if (status.authMethod === "api_key") return t("auth.claudeApi");
  if (status.authMethod !== "claude.ai")
    return t("auth.native", { name: agentManifests.claude.name });
  const subscription =
    typeof status.subscriptionType === "string"
      ? claudeSubscriptions.get(status.subscriptionType.toLowerCase())
      : undefined;
  return subscription
    ? t("auth.claudePlan", { plan: subscription })
    : t("auth.claudeSubscription");
}

function claudeAuthStatus(output: string, code: number): NativeAuthStatus {
  const status = JSON.parse(output);
  if (typeof status.loggedIn !== "boolean" || (status.loggedIn && code !== 0))
    return { auth: t("auth.native", { name: agentManifests.claude.name }) };
  const planLabel = claudePlanLabel(status);
  return {
    authenticated: status.loggedIn,
    auth: status.loggedIn
      ? planLabel
      : t("auth.nativeRequired", { name: agentManifests.claude.name }),
  };
}

interface AuthStatusParser {
  ignoreStandardError?: boolean;
  parse: (output: string, diagnostics: string, code: number) => NativeAuthStatus;
}

const authStatusParsers: Record<BuiltinEngineId, AuthStatusParser | null> = {
  claude: {
    ignoreStandardError: true,
    parse: (output, _diagnostics, code) => claudeAuthStatus(output, code),
  },
  cursor: {
    parse: (output, diagnostics, code) =>
      cursorAuthStatus(`${output}\n${diagnostics}`, code),
  },
  codex: {
    parse: (output, diagnostics, code) =>
      codexAuthStatus(`${output}\n${diagnostics}`, code),
  },
  antigravity: null,
};

export async function nativeAuthStatus(
  engine: EngineId,
  executable: string,
  cwd?: string,
): Promise<NativeAuthStatus> {
  const statusArgs = agentManifest(engine).statusArgs;
  const parser = isBuiltinEngine(engine) ? authStatusParsers[engine] : null;
  if (!statusArgs || !parser) return { auth: t("auth.agyVerified") };
  try {
    const statusProcess = Bun.spawn([executable, ...statusArgs], {
      cwd,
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
    if (statusProcess.signalCode === "SIGKILL")
      return {
        auth: t("auth.statusUnavailable", { name: agentManifest(engine).name }),
      };
    return parser.parse(output, diagnostics, code);
  } catch {
    return { auth: t("auth.native", { name: agentManifest(engine).name }) };
  }
}

export type LoginExecutor = (command: NativeLoginCommand) => Promise<number>;

const spawnLoginCommand: LoginExecutor = (command) =>
  new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      stdio: "inherit",
      shell: false,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      resolve(code ?? (signal === "SIGINT" ? 130 : 1)),
    );
  });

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
  const code = await (options.execute || spawnLoginCommand)(command);
  if (code !== 0)
    throw new Error(
      code === 130
        ? t("auth.cancelled")
        : t("auth.incomplete", {
            name: agentManifest(engine).name,
            command: loginHint(engine),
          }),
    );
  if (!options.execute) {
    const status = await nativeAuthStatus(engine, command.command);
    if (status.authenticated === false)
      throw new Error(t("auth.unconfirmed", { command: loginHint(engine) }));
  }
}
