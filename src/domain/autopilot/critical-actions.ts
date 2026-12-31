import { containsSecret, rememberTyping, wouldTypeSecret } from "../computer-control/critical-actions";
import type { ComputerInput, ForeseenInput } from "../computer-control/types";

export const secretRefusal = "Nothing was sent. Use use_secret for passwords, tokens and other secrets.";

const secretField = /\b(password|passcode|pin|senha|contrase(?:ñ|n)a|mot de passe|passwort|api[ -]?key|access[ -]?token|one[ -]?time code|verification code)\b/iu;

export function refuseSecretTyping(input: ComputerInput, next: ForeseenInput[], earlierTyping: string) {
  let typedText = earlierTyping;
  for (const step of [input, ...next]) {
    const intended = { ...step, purpose: input.purpose, critical: input.critical };
    if (wouldTypeSecret(intended, typedText) || (step.type === "text" && secretField.test(step.target ?? "")))
      throw new Error(secretRefusal);
    typedText = rememberTyping(typedText, intended);
  }
}

export function refuseEmbeddedSecret(text: string) {
  if (containsSecret(text)) throw new Error(secretRefusal);
}

export function isLocalPage(origin: string) {
  if (!URL.canParse(origin)) return false;
  const host = new URL(origin).hostname.replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]"
    || /^127(?:\.\d{1,3}){3}$/.test(host);
}
