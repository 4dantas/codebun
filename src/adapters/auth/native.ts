import { inspectAcpModels } from "../engines/acp-inspection";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { accountDirectory, accountEnvironment } from "../engines/account-environment";
import { isAccountEngine, isNativeAcpEngine, providerEngine, isBuiltinEngine, isRegistryEngine, type BuiltinEngineId, type EngineId } from "../../domain/types";
import { t } from "../../i18n/core";
import { agentManifests, agentManifest, nativeAcpArguments, resolveEngineHome } from "../engines/manifest";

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

const claudeSubscriptions = new Map([
  ["max", "Max"],
  ["pro", "Pro"],
  ["team", "Team"],
  ["enterprise", "Enterprise"],
]);

const codexSubscriptions = new Map([
  ["free", "Free"],
  ["plus", "Plus"],
  ["pro", "Pro"],
  ["team", "Team"],
  ["business", "Business"],
  ["enterprise", "Enterprise"],
  ["edu", "Edu"],
]);

function accountEmail(email: unknown): string | undefined {
  return typeof email === "string" && email.includes("@") ? email : undefined;
}

async function readCodexAccount(engine: EngineId): Promise<Pick<NativeAuthStatus, "identity" | "plan">> {
  try {
    const credentials = JSON.parse(await readFile(join(resolveEngineHome(engine), "auth.json"), "utf8"));
    const token = credentials?.tokens?.id_token;
    if (typeof token !== "string") return {};
    const payload = token.split(".")[1];
    if (!payload) return {};
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const identity = accountEmail(claims?.email) ?? accountEmail(claims?.["https://api.openai.com/profile"]?.email);
    const subscription = claims?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
    const plan = typeof subscription === "string" ? codexSubscriptions.get(subscription.toLowerCase()) : undefined;
    return { ...(identity && { identity }), ...(plan && { plan }) };
  } catch {
    return {};
  }
}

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

function claudePlanLabel(authMethod: unknown, plan: string | undefined) {
  if (authMethod === "api_key") return t("auth.claudeApi");
  if (authMethod !== "claude.ai")
    return t("auth.native", { name: agentManifests.claude.name });
  return plan
    ? t("auth.claudePlan", { plan })
    : t("auth.claudeSubscription");
}

function claudeAuthStatus(output: string, code: number): NativeAuthStatus {
  const status = JSON.parse(output);
  if (typeof status.loggedIn !== "boolean" || (status.loggedIn && code !== 0))
    return { auth: t("auth.native", { name: agentManifests.claude.name }) };
  if (!status.loggedIn)
    return { authenticated: false, auth: t("auth.nativeRequired", { name: agentManifests.claude.name }) };
  const identity = accountEmail(status.email);
  const plan = status.authMethod === "claude.ai" && typeof status.subscriptionType === "string"
    ? claudeSubscriptions.get(status.subscriptionType.toLowerCase())
    : undefined;
  return {
    authenticated: true,
    auth: claudePlanLabel(status.authMethod, plan),
    ...(identity && { identity }),
    ...(plan && { plan }),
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
  opencode: null,
  "acp:qwen-code": null,
  "acp:kimi-code": null,
};

export interface PrintedAuthStatus {
  output: string;
  diagnostics: string;
  code: number;
}

export function parsePrintedAuthStatus(
  engine: EngineId,
  { output, diagnostics, code }: PrintedAuthStatus,
): NativeAuthStatus | undefined {
  const provider = providerEngine(engine);
  const parser = isBuiltinEngine(provider) ? authStatusParsers[provider] : null;
  if (!parser) return;
  try {
    return parser.parse(output, diagnostics, code);
  } catch {
    return;
  }
}

export async function nativeAuthStatus(
  engine: EngineId,
  executable: string,
  cwd?: string,
): Promise<NativeAuthStatus> {
  const statusArgs = agentManifest(engine).statusArgs;
  const provider = providerEngine(engine);
  const parser = isBuiltinEngine(provider) ? authStatusParsers[provider] : null;
  if (isRegistryEngine(provider)) return { auth: t("acp.registryAuth", { name: agentManifest(provider).name }) };
  if (provider === "opencode") return { auth: t("auth.official", { name: "opencode" }) };
  if (!statusArgs || !parser) return { auth: t("auth.agyVerified") };
  if (isAccountEngine(engine) && !existsSync(accountDirectory(engine)))
    return { authenticated: false, auth: t("auth.statusUnavailable", { name: agentManifest(engine).name }) };
  try {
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
    if (statusProcess.signalCode === "SIGKILL")
      return {
        auth: t("auth.statusUnavailable", { name: agentManifest(engine).name }),
      };
    const status = parser.parse(output, diagnostics, code);
    return provider === "codex" && status.authenticated
      ? { ...status, ...(await readCodexAccount(engine)) }
      : status;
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
  if (code !== 0)
    throw new Error(
      code === 130
        ? t("auth.cancelled")
        : t("auth.incomplete", {
            name: agentManifest(engine).name,
            command: loginHint(engine),
          }),
    );
  if (isNativeAcpEngine(engine)) {
    const runner = command.args[0] === "-y" ? command.args.slice(0, 2) : [];
    const args = [...runner, ...nativeAcpArguments[engine]];
    const models = await inspectAcpModels(command.command, args).catch(() => undefined);
    if (!models?.length) throw new Error(t("auth.unconfirmed", { command: loginHint(engine) }));
  } else if (!options.execute) {
    const status = await nativeAuthStatus(engine, command.command);
    if (status.authenticated === false)
      throw new Error(t("auth.unconfirmed", { command: loginHint(engine) }));
  }
}
