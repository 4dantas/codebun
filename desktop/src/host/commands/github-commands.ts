import { homedir } from "node:os";
import {
  fetchGitHubProfile,
  githubLoginTerminal,
  listGitHubLogins,
  restoreActiveGitHubLogin,
} from "../../../../src/adapters/github/account";
import { githubPreferenceKey, readGitHubChoice } from "../../../../src/application/github-accounts";
import { readSpaces, type SpaceReader } from "../../../../src/application/project-spaces";
import { validateGitHubChoice, type GitHubScope } from "../../../../src/domain/github-account";
import { textIn } from "../../../../src/i18n/core";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

const loginTitle = "Login · GitHub";

function readRepairableChoice(store: SpaceReader, scope: GitHubScope) {
  try {
    return readGitHubChoice(store, scope) ?? null;
  } catch {
    return null;
  }
}

function requireScope<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  scope: GitHubScope,
) {
  const { store, conversation } = context.core;
  const available = "spaceId" in scope
    ? readSpaces(store, true).spaces.some((space) => space.id === scope.spaceId)
    : isOpenFolder(conversation.workspace, scope);
  if (!available) throw new Error(textIn(context.locale, "host.spaceUnavailable"));
}

function isOpenFolder(
  workspace: DesktopSession["conversation"]["workspace"],
  { workspaceId, rootId }: Extract<GitHubScope, { workspaceId: string }>,
) {
  return (
    workspace.id === workspaceId &&
    workspace.folders.some((folder) => folder.available && folder.id === rootId)
  );
}

async function connectAccount<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const openLogin = context.terminals.list()
    .find((terminal) => terminal.title === loginTitle && terminal.exitCode === undefined);
  if (openLogin) return openLogin;
  if (!Bun.which("gh", { PATH: process.env.PATH })) throw new Error(textIn(context.locale, "auth.notInstalled", { name: "GitHub CLI" }));
  const { active } = await listGitHubLogins();
  const { terminal, exited } = context.terminals.open({
    ...githubLoginTerminal(), cwd: homedir(), title: loginTitle, kind: "login",
  });
  context.guarded("github login", async () => {
    const exitCode = await exited;
    const connected = await restoreActiveGitHubLogin(active);
    if (exitCode === 0) context.toast("info", textIn(context.locale, "host.loginDone", { name: connected ? `@${connected}` : "GitHub" }));
  });
  return terminal;
}

export function githubCommands<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  return {
    githubSettings: async ({ scopes }) => {
      scopes.forEach((scope) => requireScope(context, scope));
      const { accounts, problem } = await listGitHubLogins();
      scopes.forEach((scope) => requireScope(context, scope));
      return { accounts, problem, choices: scopes.map((scope) => readRepairableChoice(context.core.store, scope)) };
    },
    githubProfiles: async ({ logins }) => {
      const profiles = await Promise.allSettled(logins.map(fetchGitHubProfile));
      return profiles.flatMap((profile) => profile.status === "fulfilled" ? [profile.value] : []);
    },
    githubLogin: () => connectAccount(context),
    githubSave: ({ changes }) => {
      const validChanges = changes.map(({ scope, choice }) => {
        requireScope(context, scope);
        return { key: githubPreferenceKey(scope), choice: choice && validateGitHubChoice(choice) };
      });
      const { store } = context.core;
      for (const { key, choice } of validChanges)
        if (choice) store.setPreference(key, JSON.stringify(choice));
        else store.deletePreference(key);
      context.schedule();
    },
  } satisfies Partial<Handlers>;
}
