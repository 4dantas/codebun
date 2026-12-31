import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchGitHubProfile,
  githubGitEnvironment,
  githubLoginTerminal,
  listGitHubLogins,
  parseGitHubLogins,
  restoreActiveGitHubLogin,
} from "../src/adapters/github/account";
import { sessionEnvironment } from "../src/adapters/engines/session-environment";
import { run } from "../src/adapters/process/process";
import { t } from "../src/i18n/core";
import { githubPreferenceKey, resolveGitHubChoice, sessionGitHubAccount } from "../src/application/github-accounts";
import { spacesKey } from "../src/application/project-spaces";
import { validateGitHubChoice, type GitHubAccount } from "../src/domain/github-account";

function account(login: string): GitHubAccount {
  return { mode: "account", login, author: { name: login, email: login + "@example.org" }, https: true, sessions: false };
}

test("existing spaces inherit the system until configured and root exceptions stay local", () => {
  const preferences = new Map<string, string>();
  const store = { preference: (key: string) => preferences.get(key) };
  const scope = { workspaceId: "app", rootId: "server" };
  preferences.set(spacesKey, JSON.stringify({
    spaces: ["default", "work"].map((id) => ({ id, name: id, icon: "Star", color: "accent" })),
    membership: { app: "work" },
  }));
  const resolve = () => resolveGitHubChoice(store, scope.workspaceId, scope.rootId);
  expect(resolve()).toEqual({ mode: "system" });
  preferences.set(githubPreferenceKey({ spaceId: "work" }), JSON.stringify(account("company")));
  expect(resolve()).toEqual(account("company"));
  expect(sessionGitHubAccount(store, "app", "server")).toBeUndefined();
  const personal = { ...account("personal"), sessions: true };
  preferences.set(githubPreferenceKey(scope), JSON.stringify(personal));
  expect(sessionGitHubAccount(store, "app", "server")).toEqual(personal);
  expect(resolveGitHubChoice(store, "app", "client")).toEqual(account("company"));
  expect(resolveGitHubChoice(store, "other", "server")).toEqual({ mode: "system" });
  preferences.set(githubPreferenceKey(scope), '{"mode":"disabled"}');
  expect(resolve()).toEqual({ mode: "disabled" });
  preferences.set(githubPreferenceKey(scope), "broken");
  expect(resolve).toThrow();
});

test("only login names from valid GitHub.com sessions reach the selector", () => {
  const session = { login: "company", token: "sensitive", state: "success" };
  expect(parseGitHubLogins(JSON.stringify({ hosts: {
    "github.com": [session, { ...session, login: "expired", state: "error", error: "HTTP 401", active: true }, { ...session, login: "a;echo" }],
    "other.example": [session],
  } }))).toEqual({ accounts: ["company"], active: "expired" });
  expect(parseGitHubLogins("broken")).toEqual({ accounts: [], problem: "unreachable" });
  expect(parseGitHubLogins('{"hosts":{}}')).toEqual({ accounts: [] });
  expect(parseGitHubLogins('{"hosts":{"github.com":[{"login":"company","state":"error"}]}}'))
    .toEqual({ accounts: ["company"], problem: "unreachable" });
  const offline = [{ ...session, state: "timeout" }, { ...session, login: "ana", state: "error", error: "dial tcp: no route to host" },
    { ...session, login: "gone", state: "error", error: "HTTP 401: Bad credentials" }];
  expect(parseGitHubLogins(JSON.stringify({ hosts: { "github.com": offline } })))
    .toEqual({ accounts: ["company", "ana"], active: undefined, problem: "unreachable" });
  expect(validateGitHubChoice({ ...account("company"), ...session })).toEqual(account("company"));
  expect(() => validateGitHubChoice(account("bad;echo"))).toThrow();
  expect(() => validateGitHubChoice({ ...account("company"), author: { name: "Name", email: "bad" } })).toThrow();
  expect(() => validateGitHubChoice({ ...account("company"), author: { name: "Na\u007fme", email: "a@b" } })).toThrow();
});

test("new sessions preserve existing Git options without passing a stored token", async () => {
  const inherited = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "existing" };
  const scoped = await sessionEnvironment({ githubAccount: { ...account("company"), sessions: true } }, inherited);
  expect(scoped.GIT_CONFIG_COUNT).toBe("3");
  expect(scoped.GIT_CONFIG_VALUE_0).toBe("existing");
  expect(scoped.GIT_COMMITTER_EMAIL).toBe("company@example.org");
  expect(scoped.GH_TOKEN).toBeUndefined();
  expect(await sessionEnvironment({}, inherited)).toBe(inherited);
  expect(githubGitEnvironment({ ...account("company"), author: undefined, https: false })).toEqual({});
});

test("parallel Git helpers use distinct accounts, refuse fallback and leave other hosts untouched", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "github-helper-"));
  try {
    await writeFile(join(cwd, "gh"), `#!/bin/sh
test "$1 $2 $3 $4 $5" = "auth token --hostname github.com --user" || exit 1
test -z "$GH_TOKEN$GITHUB_TOKEN" || exit 1
test "$6" != expired || exit 1
echo "fixture-$6"
`, { mode: 0o755 });
    const config = join(cwd, "gitconfig");
    await writeFile(config, '[credential]\n helper = "!f() { echo username=system; echo password=fallback; }; f"\n');
    const fill = (login: string, host = "github.com") => run(["git", "credential", "fill"], {
      cwd, input: `protocol=https\nhost=${host}\n\n`,
      env: {
        PATH: cwd + ":" + process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: config,
        GIT_TERMINAL_PROMPT: "0", GH_TOKEN: "wrong", GITHUB_TOKEN: "wrong",
        ...githubGitEnvironment(account(login), {}),
      },
    });
    const [work, personal, expired, other] = await Promise.all([
      fill("company"), fill("personal"), fill("expired"), fill("company", "other.example"),
    ]);
    expect(work.stdout.toString()).toContain("password=fixture-company");
    expect(personal.stdout.toString()).toContain("password=fixture-personal");
    expect(expired.code).not.toBe(0);
    expect(expired.stdout.length).toBe(0);
    expect(other.stdout.toString()).toContain("password=fallback");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("local gh access requires explicit consent and never falls back on failed verification", async () => {
  const githubAccount = { ...account("company"), sessions: true, shareToken: true };
  const inherited = { GH_TOKEN: "personal" };
  const unavailable = async () => { throw new Error("expired"); };
  const confirmed = await sessionEnvironment({ githubAccount }, inherited, async (login) => ({
    GH_TOKEN: login, GH_REPO: "", GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GITHUB_TOKEN: "", GH_DEBUG: "",
  }));
  expect(confirmed.GH_TOKEN).toEqual("company");
  expect(inherited.GH_TOKEN).toEqual("personal");
  await expect(sessionEnvironment({ githubAccount }, inherited, unavailable)).rejects.toThrow("expired");
  const optedOut = { ...githubAccount, shareToken: false };
  expect((await sessionEnvironment({ githubAccount: optedOut }, {}, unavailable)).GH_TOKEN).toBeUndefined();
});

test("connecting an account keeps the active GitHub login and reads its public profile", async () => {
  const directory = await mkdtemp(join(tmpdir(), "github-login-"));
  const originalPath = process.env.PATH;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("", { status: 404 })) as unknown as typeof fetch);
  const activeLogin = join(directory, "active");
  try {
    await writeFile(join(directory, "gh"), `#!/bin/sh
active=$(cat "${activeLogin}")
case "$1 $2" in
  "auth status") printf '{"hosts":{"github.com":[{"login":"personal","state":"success","active":%s},{"login":"company","state":"success","active":%s}]}}' \
    "$([ "$active" = personal ] && echo true || echo false)" "$([ "$active" = company ] && echo true || echo false)" ;;
  "auth switch") test ! -e "${activeLogin}.locked" && printf %s "$6" > "${activeLogin}" ;;
  "auth token") echo "fixture-$6" ;;
  "api --hostname") echo "{\\"login\\":\\"\${GH_TOKEN#fixture-}\\",\\"id\\":7,\\"name\\":null,\\"email\\":null}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    process.env.PATH = directory + ":" + originalPath;
    await writeFile(activeLogin, "company");
    expect(await restoreActiveGitHubLogin("personal")).toBe("company");
    expect(await readFile(activeLogin, "utf8")).toBe("personal");
    await writeFile(activeLogin, "company");
    await writeFile(`${activeLogin}.locked`, "");
    await expect(restoreActiveGitHubLogin("personal")).rejects.toThrow("gh auth switch --user personal");
    await writeFile(activeLogin, "personal");
    await restoreActiveGitHubLogin("removed");
    await restoreActiveGitHubLogin(undefined);
    expect(await readFile(activeLogin, "utf8")).toBe("personal");
    expect(await fetchGitHubProfile("company")).toEqual({
      login: "company", name: "company", email: "7+company@users.noreply.github.com", avatar: undefined,
    });
    const failWith = (command: string, reason: string) =>
      writeFile(join(directory, "gh"), `#!/bin/sh\ntest "$1 $2" = "auth token" && echo fixture && exit 0\ntest "$1" = ${command} && echo "${reason}" >&2\nexit 1\n`, { mode: 0o755 });
    for (const [reason, message] of [
      ["gh: Bad credentials (HTTP 401)", t("github.loginRequired", { login: "company" })],
      ["error connecting to api.github.com", t("github.unreachable")],
      ["gh: API rate limit exceeded (HTTP 403)", t("github.rateLimited")],
    ] as const) {
      await failWith("api", reason);
      await expect(fetchGitHubProfile("company")).rejects.toThrow(message);
    }
    await failWith("auth", "unknown flag: --json");
    expect(await listGitHubLogins()).toEqual({ accounts: [], problem: "outdated" });
    await failWith("auth", "context deadline exceeded");
    expect(await listGitHubLogins()).toEqual({ accounts: [], problem: "unreachable" });
  } finally {
    process.env.PATH = originalPath;
    fetchSpy.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the login terminal can prompt and ignores tokens from the environment", () => {
  const { environment } = githubLoginTerminal({ GH_PROMPT_DISABLED: "1", GH_TOKEN: "stored", GITHUB_TOKEN: "stored", PATH: "/bin" });
  expect(environment).toEqual({ GH_TOKEN: "", GITHUB_TOKEN: "", PATH: "/bin" } as typeof environment);
});
