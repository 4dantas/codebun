import { resolveGitHubChoice, spaceGitHubChoice } from "../../../../src/application/github-accounts";
import { githubApiEnvironment, githubGitEnvironment } from "../../../../src/adapters/github/account";
import type { HostContext } from "../api/host";
import type { FeatureSlot } from "./feature-slot";

export interface PreferenceScope {
  id: string;
  preferenceStore: () => FeatureSlot["preferences"];
  isEnabled: () => boolean;
}

export function createPreferenceAccess({ id, preferenceStore, isEnabled }: PreferenceScope) {
  const prefix = `feature:${id}:`;
  const prefixed = (related: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(related).map(([name, text]) => [prefix + name, text]),
    );
  return {
    preference: (key) => preferenceStore().preference(prefix + key),
    setPreference: (key, value) =>
      preferenceStore().setPreference(prefix + key, String(value)),
    comparePreference: (key, expected, value, related = {}) => {
      if (!isEnabled()) return false;
      return preferenceStore().comparePreference(
        prefix + key,
        expected,
        value,
        { related: prefixed(related), enabledKey: `feature:${id}` },
      );
    },
  } satisfies Partial<HostContext>;
}

export function createGitHubAccess(
  session: () => FeatureSlot["session"],
  preferenceStore: PreferenceScope["preferenceStore"],
): NonNullable<HostContext["githubAccess"]> {
  return (path) => {
    const workspace = session().current().workspace;
    const folder = workspace.folders.find((folder) => folder.path === path);
    const choice = folder
      ? resolveGitHubChoice(preferenceStore(), workspace.id, folder.id)
      : spaceGitHubChoice(preferenceStore(), workspace.id);
    return {
      isDisabled: choice.mode === "disabled",
      gitEnvironment: choice.mode === "account" ? githubGitEnvironment(choice) : {},
      apiEnvironment: choice.mode === "account" ? () => githubApiEnvironment(choice.login) : undefined,
    };
  };
}
