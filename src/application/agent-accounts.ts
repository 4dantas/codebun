import { randomUUID } from "node:crypto";
import { isAccountEngine, providerEngine, type AccountEngineId, type AccountProvider, type EngineId } from "../domain/types";
import { t } from "../i18n/core";
import type { Preferences } from "../ports/persistence";
import { projectSpace, readSpaces } from "./project-spaces";

export interface AgentAccount {
  id: AccountEngineId | AccountProvider;
  tag: string;
  space?: string;
}

const accountsKey = "agent-accounts";
const tagPattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{0,23}$/u;
const supportsAccounts = (engine: string): engine is AccountProvider =>
  engine === "claude" || engine === "codex";

export function readAgentAccounts(store: Pick<Preferences, "preference">): AgentAccount[] {
  const saved = store.preference(accountsKey);
  if (!saved) return [];
  const accounts: AgentAccount[] = JSON.parse(saved);
  return accounts.filter(account => (supportsAccounts(account.id) || isAccountEngine(account.id))
    && typeof account.tag === "string" && tagPattern.test(account.tag));
}

export function saveAgentAccount(
  store: Preferences,
  workspaceId: string,
  request: { engine: EngineId; tag: string; create?: boolean },
) {
  const { engine, create } = request;
  if (typeof request.tag !== "string" || (!supportsAccounts(engine) && !isAccountEngine(engine)))
    throw new Error(t("cmd.chooseEngine"));
  const tag = request.tag.trim().normalize("NFC");
  const accounts = readAgentAccounts(store);
  const existing = accounts.find(account => account.id === engine);
  if (isAccountEngine(engine) && (create || !existing)) throw new Error(t("cmd.chooseEngine"));
  if ((tag || create || isAccountEngine(engine)) && !tagPattern.test(tag))
    throw new Error(t("accounts.invalidTag"));
  if (accounts.some(account => (create || account.id !== engine)
    && providerEngine(account.id) === providerEngine(engine)
    && account.tag.toLowerCase() === tag.toLowerCase()))
    throw new Error(t("accounts.duplicateTag"));
  const space = projectSpace(readSpaces(store), workspaceId);
  const id = create && supportsAccounts(engine)
    ? `${engine}@${randomUUID().replaceAll("-", "")}` as AccountEngineId
    : engine;
  const updated = accounts.filter(account => account.id !== id);
  if (tag) updated.push({ id, tag, ...(create ? { space } : existing?.space ? { space: existing.space } : {}) });
  store.setPreference(accountsKey, JSON.stringify(updated));
  return id;
}

export function forgetAgentAccount(store: Preferences, engine: AccountEngineId) {
  store.setPreference(accountsKey, JSON.stringify(readAgentAccounts(store).filter(account => account.id !== engine)));
}
