import { validateGitHubChoice, type GitHubScope, type GitHubChoice } from "../domain/github-account";
import { MACHINE_WORKSPACE_ID } from "../domain/workspace-scope";
import { projectSpace, readSpaces, type SpaceReader } from "./project-spaces";

export function githubProjectPrefix(workspaceId: string) {
  return `github:root:${workspaceId}:`;
}

export function githubPreferenceKey(scope: GitHubScope) {
  return "spaceId" in scope ? `github:space:${scope.spaceId}` : githubProjectPrefix(scope.workspaceId) + scope.rootId;
}

export function readGitHubChoice(store: SpaceReader, scope: GitHubScope) {
  const saved = store.preference(githubPreferenceKey(scope));
  return saved === undefined ? undefined : validateGitHubChoice(JSON.parse(saved));
}

export function spaceGitHubChoice(store: SpaceReader, workspaceId: string): GitHubChoice {
  if (workspaceId === MACHINE_WORKSPACE_ID) return { mode: "system" };
  const spaceId = projectSpace(readSpaces(store, true), workspaceId);
  return readGitHubChoice(store, { spaceId }) ?? { mode: "system" };
}

export function resolveGitHubChoice(store: SpaceReader, workspaceId: string, rootId: string) {
  return readGitHubChoice(store, { workspaceId, rootId }) ?? spaceGitHubChoice(store, workspaceId);
}

export function sessionGitHubAccount(store: SpaceReader, workspaceId: string, rootId: string) {
  const choice = resolveGitHubChoice(store, workspaceId, rootId);
  return choice.mode === "account" && choice.sessions ? choice : undefined;
}
