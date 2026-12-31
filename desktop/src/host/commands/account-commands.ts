import { readAgentAccounts, saveAgentAccount } from "../../../../src/application/agent-accounts";
import { isAccountEngine } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { requireEngine } from "./host-command-validation";
export { installInBackground } from "./installation-commands";
export { registryCommands } from "./registry-commands";

import { rm } from "node:fs/promises";
import { removeAgentAccount } from "../../../../src/application/agent-account-removal";
import { accountDirectory } from "../../../../src/adapters/engines/account-environment";
import { type AccountEngineId } from "../../../../src/domain/types";
import { activeTaskStates } from "../sessions/session-activity";
import { forgetCallAgent } from "../voice/voice";

export function pluginCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    pluginConnect: ({ id }) => {
      requireEngine(id);
      context.plugins.setConnected(id, true);
      const core = context.core;
      const isUsableFallback =
        !isAccountEngine(id) && core.availableEngines().includes(id);
      if (
        isUsableFallback &&
        !context.plugins.connected(core.main.engine) &&
        !core.main.busy
      )
        context.runCommand(() => core.switch(id));
      core.notify();
      context.guarded("refresh plugins", () => context.refreshAgentConnections());
    },
    pluginDisconnect: ({ id }) => {
      requireEngine(id);
      const core = context.core;
      if (isEngineWorking(context, id))
        throw new Error(t("host.pluginWorking", { name: agentManifest(id).name }));
      context.plugins.setConnected(id, false);
      const next = core.availableEngines()[0];
      if (core.main.engine === id && next && !isAccountEngine(id) && !isAccountEngine(next))
        context.runCommand(() => core.switch(next));
      core.notify();
      context.guarded("refresh plugins", () => context.refreshAgentConnections());
    },
    pluginsRefresh: () =>
      context.guarded("refresh plugins", () => context.refreshAgentConnections()),
  } satisfies Partial<Handlers>;
}

export function accountCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    saveAgentAccount: async (request) => {
      const { store, conversation } = context.core;
      const engine = store.writeSessionChanges(() => saveAgentAccount(store, conversation.workspace.id, request));
      context.plugins.syncRegistryAdapters();
      context.core.notify();
      const refreshConnections = () =>
        context.guarded("refresh plugins", () => context.refreshAgentConnections());
      if (!request.create || !isAccountEngine(engine)) {
        refreshConnections();
        return null;
      }
      try {
        const loginTerminal = await context.login(engine);
        refreshConnections();
        return loginTerminal;
      } catch (error) {
        await discardAccount(context, engine);
        throw error;
      }
    },
    removeAgentAccount: async ({ engine }) => {
      const accounts = readAgentAccounts(context.core.store);
      if (!isAccountEngine(engine) || !accounts.some(account => account.id === engine))
        throw new Error(t("cmd.chooseEngine"));
      if (isAccountInUse(context, engine))
        throw new Error(t("accounts.removeWorking"));
      await discardAccount(context, engine);
    },
  } satisfies Partial<Handlers>;
}

export async function discardAccount<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  account: AccountEngineId,
) {
  for (const session of context.liveSessions()) await session.leaveRemovedAccount(account);
  await rm(accountDirectory(account), { recursive: true, force: true });
  const { store } = context.core;
  store.writeSessionChanges(() => removeAgentAccount(store, account));
  forgetCallAgent(store, account);
  context.plugins.syncRegistryAdapters();
  context.core.notify();
  context.guarded("refresh plugins", () => context.refreshAgentConnections());
}

export function isAccountInUse<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  account: AccountEngineId,
) {
  const { store } = context.core;
  return (
    isEngineWorking(context, account) ||
    context.isLoggingIn(account) ||
    [...context.liveSessions()].some((session) => isSessionWorkingWith(session, account)) ||
    store.allConversations().some(({ id, engine }) => engine === account && !!store.holder(id))
  );
}

export function isEngineWorking<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  engine: string,
) {
  return (
    isSessionWorkingWith(context.core, engine) ||
    [...context.parked.values()].some(
      ({ core }) => core.main.engine === engine || isSessionWorkingWith(core, engine),
    )
  );
}

export function isSessionWorkingWith(session: DesktopSession, engine: string) {
  if (session.switchTarget?.engine === engine) return true;
  if (session.attendant?.engine === engine) return true;
  return (
    isPrincipalWorkingWith(session, engine) ||
    session.tasks.some(
      (task) => task.engine === engine && activeTaskStates.includes(task.state),
    )
  );
}

function isPrincipalWorkingWith({ main }: DesktopSession, engine: string) {
  return main.engine === engine && (!!main.busy || main.state === "unknown");
}
