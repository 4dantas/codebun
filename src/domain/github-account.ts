export type GitHubScope = { spaceId: string } | { workspaceId: string; rootId: string };

export interface GitHubAccount {
  mode: "account";
  login: string;
  author?: { name: string; email: string };
  https: boolean;
  sessions: boolean;
  shareToken?: boolean;
}

export interface GitHubProfile {
  login: string;
  name: string;
  email: string;
  avatar?: string;
}

export class GitHubAccessError extends Error {}

export type GitHubAccountsProblem = "outdated" | "unreachable";

export type GitHubChoice = GitHubAccount | { mode: "disabled" } | { mode: "system" };

export function isGitHubLogin(login: unknown): login is string {
  return typeof login === "string" && /^[a-z\d][a-z\d_-]{0,99}$/i.test(login);
}

function isAuthorName(name: unknown) {
  return typeof name === "string" && !!name.trim() && !/[<>\p{Cc}]/u.test(name);
}

function isAuthorEmail(email: unknown) {
  return typeof email === "string" && /^[^@<>\s\p{Cc}]+@[^@<>\s\p{Cc}]+$/u.test(email);
}

export function validateGitHubChoice(choice: GitHubChoice): GitHubChoice {
  if (choice?.mode === "system" || choice?.mode === "disabled") return { mode: choice.mode };
  if (choice?.mode !== "account" || !isGitHubLogin(choice.login) ||
      typeof choice.https !== "boolean" || typeof choice.sessions !== "boolean")
    throw new Error("Invalid GitHub account");
  const { login, https, sessions, author } = choice;
  const account: GitHubAccount = { mode: "account", login, https, sessions };
  if (sessions && choice.shareToken === true) account.shareToken = true;
  if (!author) return account;
  if (!isAuthorName(author.name) || !isAuthorEmail(author.email))
    throw new Error("Invalid Git author");
  return { ...account, author: { name: author.name.trim(), email: author.email } };
}
