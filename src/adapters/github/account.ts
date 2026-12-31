import { z } from "zod";
import { GitHubAccessError, isGitHubLogin, type GitHubAccount, type GitHubAccountsProblem, type GitHubProfile } from "../../domain/github-account";
import { t } from "../../i18n/core";
import { run } from "../process/process";
import { fetchUserAvatar } from "./repository";

const githubTimeoutMs = 15_000;
const storedAccounts = { GH_DEBUG: "", GH_TOKEN: "", GITHUB_TOKEN: "", GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" };

const statusSchema = z.object({
  hosts: z.object({
    "github.com": z.array(z.object({ login: z.string(), state: z.string(), active: z.boolean().optional(), error: z.string().optional() })).default([]),
  }),
});
const viewerSchema = z.object({
  login: z.string(),
  id: z.number().int().positive().safe(),
  name: z.string().nullish(),
  email: z.string().nullish(),
});

interface GitHubLogins {
  accounts: string[];
  active?: string;
  problem?: GitHubAccountsProblem;
}

type GitHubSession = z.infer<typeof statusSchema>["hosts"]["github.com"][number];

export async function listGitHubLogins(): Promise<GitHubLogins> {
  const status = await run(["gh", "auth", "status", "--hostname", "github.com", "--json", "hosts"], {
    env: storedAccounts, timeoutMs: githubTimeoutMs,
  }).catch(() => undefined);
  if (!status) return { accounts: [], problem: "unreachable" };
  if (status.code !== 0)
    return { accounts: [], problem: status.stderr.includes("unknown flag") ? "outdated" : "unreachable" };
  return parseGitHubLogins(status.stdout.toString());
}

const isRejectedCredential = (reason: string) => /HTTP 401|bad credentials/i.test(reason);

function isUnverified({ state, error }: GitHubSession) {
  return state === "timeout" || (state === "error" && !isRejectedCredential(error ?? ""));
}

export function parseGitHubLogins(output: string): GitHubLogins {
  try {
    const sessions = statusSchema.parse(JSON.parse(output)).hosts["github.com"]
      .filter((session) => isGitHubLogin(session.login));
    return {
      accounts: sessions
        .filter((session) => session.state === "success" || isUnverified(session))
        .map((session) => session.login),
      active: sessions.find((session) => session.active)?.login,
      ...(sessions.some(isUnverified) ? { problem: "unreachable" as const } : {}),
    };
  } catch {
    return { accounts: [], problem: "unreachable" };
  }
}

async function tokenEnvironment(login: string) {
  if (!isGitHubLogin(login)) throw new Error("Invalid GitHub account");
  const credential = await run(["gh", "auth", "token", "--hostname", "github.com", "--user", login], {
    env: storedAccounts, timeoutMs: githubTimeoutMs,
  });
  const token = credential.stdout.toString().trim();
  if (credential.code || !token) throw new GitHubAccessError(t("github.loginRequired", { login }));
  return { ...storedAccounts, GH_TOKEN: token, GH_REPO: "" };
}

function viewerFailure(login: string, reason: string) {
  if (isRejectedCredential(reason)) return new GitHubAccessError(t("github.loginRequired", { login }));
  return new GitHubAccessError(t(/rate limit|HTTP 429/i.test(reason) ? "github.rateLimited" : "github.unreachable"));
}

async function readViewer(login: string, env: Record<string, string>) {
  const response = await run(["gh", "api", "--hostname", "github.com", "user"], { env, timeoutMs: githubTimeoutMs });
  if (response.code) throw viewerFailure(login, response.stderr);
  const viewer = viewerSchema.safeParse(JSON.parse(response.stdout.toString())).data;
  if (viewer?.login.toLowerCase() !== login.toLowerCase()) throw new GitHubAccessError(t("github.loginRequired", { login }));
  return viewer;
}

export async function githubApiEnvironment(login: string) {
  const env = await tokenEnvironment(login);
  await readViewer(login, env);
  return env;
}

export async function fetchGitHubProfile(login: string): Promise<GitHubProfile> {
  const { id, name, email } = await readViewer(login, await tokenEnvironment(login));
  return {
    login,
    name: name?.trim() || login,
    email: email || `${id}+${login}@users.noreply.github.com`,
    avatar: await fetchUserAvatar(id),
  };
}

export function githubLoginTerminal(inherited = process.env) {
  const { GH_PROMPT_DISABLED: _, ...environment } = inherited;
  return {
    command: ["gh", "auth", "login", "--hostname", "github.com", "--web"],
    environment: { ...environment, GH_TOKEN: "", GITHUB_TOKEN: "" },
  };
}

export async function restoreActiveGitHubLogin(previous: string | undefined) {
  const { accounts, active } = await listGitHubLogins();
  if (!previous || active === previous || !accounts.includes(previous)) return active;
  const change = await run(["gh", "auth", "switch", "--hostname", "github.com", "--user", previous], {
    env: storedAccounts, timeoutMs: githubTimeoutMs,
  });
  if (change.code) throw new Error(t("github.activeNotRestored", { login: previous }));
  return active;
}

function credentialHelper(login: string) {
  if (!isGitHubLogin(login)) throw new Error("Invalid GitHub account");
  return `!f() { test "$1" = get || exit 0; token=$(GH_TOKEN= GITHUB_TOKEN= gh auth token --hostname github.com --user ${login}) && test -n "$token" || { echo quit=true; exit 0; }; printf 'username=%s\\npassword=%s\\n' '${login}' "$token"; }; f`;
}

export function githubGitEnvironment(account: GitHubAccount, inherited = process.env) {
  const environment: Record<string, string> = {};
  if (account.author) {
    environment.GIT_AUTHOR_NAME = environment.GIT_COMMITTER_NAME = account.author.name;
    environment.GIT_AUTHOR_EMAIL = environment.GIT_COMMITTER_EMAIL = account.author.email;
  }
  if (account.https) {
    let index = Number(inherited.GIT_CONFIG_COUNT ?? 0);
    if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid GIT_CONFIG_COUNT");
    for (const helper of ["", credentialHelper(account.login)]) {
      environment[`GIT_CONFIG_KEY_${index}`] = "credential.https://github.com.helper";
      environment[`GIT_CONFIG_VALUE_${index++}`] = helper;
    }
    environment.GIT_CONFIG_COUNT = String(index);
  }
  return environment;
}
