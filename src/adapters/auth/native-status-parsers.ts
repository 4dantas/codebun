import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { providerEngine, isBuiltinEngine, type BuiltinEngineId, type EngineId } from "../../domain/types";
import { t } from "../../i18n/core";
import { agentManifests, resolveEngineHome } from "../engines/manifest";
import type { NativeAuthStatus } from "./native";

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

export async function readCodexAccount(engine: EngineId): Promise<Pick<NativeAuthStatus, "identity" | "plan">> {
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

export interface AuthStatusParser {
  ignoreStandardError?: boolean;
  parse: (output: string, diagnostics: string, code: number) => NativeAuthStatus;
}

export const authStatusParsers: Record<BuiltinEngineId, AuthStatusParser | null> = {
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

export function authStatusParser(engine: EngineId) {
  const provider = providerEngine(engine);
  return isBuiltinEngine(provider) ? authStatusParsers[provider] : null;
}

export function parsePrintedAuthStatus(
  engine: EngineId,
  { output, diagnostics, code }: PrintedAuthStatus,
): NativeAuthStatus | undefined {
  const parser = authStatusParser(engine);
  if (!parser) return;
  try {
    return parser.parse(output, diagnostics, code);
  } catch {
    return;
  }
}
