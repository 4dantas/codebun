import { t } from "../i18n/core";
import { OutcomeUnknownError } from "../domain/types";
import type { EngineId } from "../domain/types";

export type { LoginConnection, LoginRequest } from "../domain/authentication";

export class AuthenticationRequiredError extends Error {
  constructor(readonly engine: EngineId, engineName: string) {
    super(t("auth.required", { name: engineName, engine }));
    this.name = "AuthenticationRequiredError";
  }
}
export function authenticationError(
  error: unknown,
  engine: EngineId,
  engineName: string,
): AuthenticationRequiredError | undefined {
  if (error instanceof AuthenticationRequiredError) return error;
  if (requiresAuthentication(error, engine))
    return new AuthenticationRequiredError(engine, engineName);
}

export function isKimiSubscriptionDenied(error: unknown, engine: EngineId): boolean {
  return engine === "acp:kimi-code" && error instanceof Error && !(error instanceof OutcomeUnknownError) &&
    /\b(?:subscription|plan) (?:does not|doesn't) (?:have access to|include(?: access to)?) Kimi Code\b/i.test(error.message);
}

const usageLimitMessage =
  /api[ _-]?key|chave[^\n]*api|quota|rate.?limit|billing|credits?|payment|usage[ _-]?limit|limit[^\n]*(?:reached|exceeded)/i;
const loginMessage =
  /auth[_ -]?required|authentication[_ -]?(?:required|error)|not[_ -]?(?:logged|signed)[_ -]?in|please (?:run|use) [^\n]*\/login|oauth[^\n]*(?:expired|invalid)|(?:credentials?|token)[^\n]*expired|unauthenticated|login required|sign.?in required/i;
const enginesWithNativeLoginCode: EngineId[] = ["antigravity", "cursor", "opencode"];
const nativeLoginErrorCode = -32000;

export function requiresAuthentication(error: unknown, engine: EngineId): boolean {
  if (error instanceof AuthenticationRequiredError) return true;
  if (!(error instanceof Error) || error instanceof OutcomeUnknownError) return false;
  return !isUnrelatedRefusal(error, engine) &&
    (hasNativeLoginCode(error, engine) || loginMessage.test(error.message));
}

function isUnrelatedRefusal(error: Error, engine: EngineId): boolean {
  return isKimiSubscriptionDenied(error, engine) ||
    usageLimitMessage.test(error.message) ||
    /\bmcp\b/i.test(error.message);
}

function hasNativeLoginCode(error: Error, engine: EngineId): boolean {
  const { code } = error as Error & { code?: number };
  return enginesWithNativeLoginCode.includes(engine) && code === nativeLoginErrorCode;
}
