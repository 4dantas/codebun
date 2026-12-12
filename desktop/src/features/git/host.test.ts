import { afterEach, expect, mock, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { HostContext } from "../api/host";
import service, { changedRanges, parseBlame, parseStatus, splitHunks } from "./host";
import type { Notices } from "./shared";

const scratch = "/tmp/cb-w/git";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(options: { empty?: boolean; gh?: boolean; locale?: HostContext["locale"] } = {}) {
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, "fixture-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, "repo");
  await mkdir(repo);
  const commands: string[][] = [];
  const events: { name: keyof Notices; payload: any }[] = [];
  const tasks: { data: string }[] = [];
  const preferences = new Map<string, string>();
  const starts: Parameters<HostContext["background"]>[0][] = [];
  const readOnlyTurn = mock<HostContext["readOnlyTurn"]>(async () => {
    throw new Error("Unexpected read-only turn");
  });
  const ghReplies: Record<
    string,
    { code: number; stdout: string; stderr: string }
  > = {};
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const execute = async (
    args: string[],
    cwd = repo,
    extraEnv?: Record<string, string>,
    input?: string,
  ) => {
    const child = Bun.spawn(args, {
      cwd,
      env: { ...env, ...extraEnv },
      stdin: input === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (input !== undefined && child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };
  const git = async (...args: string[]) => {
    const result = await execute(["git", ...args]);
    if (result.code) throw new Error(result.stderr || result.stdout);
    return result.stdout;
  };
  await git("init", "-q", "-b", "main");
  if (!options.empty) {
    await writeFile(
      join(repo, "file.txt"),
      Array.from({ length: 32 }, (_, index) => `line ${index + 1}\n`).join(""),
    );
    await git("add", ".");
    await git("commit", "-qm", "Initial");
  }
  let activeRoot = repo;
  const partial: Partial<HostContext<Notices>> = {
    id: "git",
    root: () => activeRoot,
    workspace: () => ({
      id: "fixture",
      name: "Fixture",
      folders: [
        { id: "root", name: "Fixture", path: activeRoot, available: true },
      ],
      activeRootId: "root",
    }),
    locale: options.locale ?? (() => "en"),
    preference: (key) => preferences.get(key),
    setPreference: (key, value) => { preferences.set(key, value); },
    background: async (input) => {
      starts.push(input);
      return { id: `git-session-${starts.length}` };
    },
    readOnlyTurn,
    worktreeTasks: (path) => tasks
      .map(({ data }) => JSON.parse(data))
      .filter((task) => task.changeSet.worktree === path),
    conversation: {
      current: () => {
        throw new Error("unused");
      },
      messages: () => [],
      tasks: () => [],
      onChange: () => {
        throw new Error("No subscriptions");
      },
    },
    emit: (name, payload) => {
      events.push({ name, payload });
    },
    toast: () => {},
    exec: async (args, options) => {
      commands.push(args);
      if (args[0] === "gh") {
        if (!options) throw new Error("Expected process options");
        const reply = ghReplies[args.slice(1).join(" ")];
        if (reply) return reply;
        if (args[1] === "--version")
          return { code: 0, stdout: "gh fixture", stderr: "" };
        throw new Error(
          "Unexpected GitHub request: " + args.slice(1).join(" "),
        );
      }
      const result = await execute(
        args,
        options?.cwd ?? activeRoot,
        options?.env,
        options?.input,
      );
      if (result.stdout) options?.onOutput?.("stdout", result.stdout);
      if (result.stderr) options?.onOutput?.("stderr", result.stderr);
      return result;
    },
    watch: () => {
      throw new Error("No watchers");
    },
  };
  const context = partial as HostContext<Notices>;
  if (!options.gh) {
    const run = context.exec;
    context.exec = (args, options) =>
      args[0] === "gh"
        ? (commands.push(args), Promise.reject(new Error("not installed")))
        : run(args, options);
  }
  const handlers = (await service(context)).handlers;
  return {
    directory,
    repo,
    git,
    handlers,
    context,
    commands,
    events,
    tasks,
    ghReplies,
    preferences,
    starts,
    readOnlyTurn,
    setRoot: (path: string) => {
      activeRoot = path;
    },
  };
}

test("service is inert until opened; status handles empty repositories and gh absence", async () => {
  const f = await fixture({ empty: true });
  expect(f.commands).toHaveLength(0);
  const status = await f.handlers.status(undefined);
  expect(status).toMatchObject({
    root: f.repo,
    branch: "main",
    head: undefined,
    changes: [],
    hasGitHubCli: false,
  });
  expect(f.events).toContainEqual({
    name: "branch",
    payload: { root: f.repo, branch: "main" },
  });
  expect(await f.handlers.history({})).toEqual([]);
});

test("porcelain parser preserves rename paths, whitespace and conflicts", () => {
  expect(
    parseStatus(
      "R  new name\t.txt\0old\nname.txt\0?? :(glob)*.txt\0UU conflict.txt\0",
    ),
  ).toEqual([
    {
      path: "new name\t.txt",
      oldPath: "old\nname.txt",
      index: "R",
      worktree: " ",
      conflict: false,
    },
    {
      path: ":(glob)*.txt",
      oldPath: undefined,
      index: "?",
      worktree: "?",
      conflict: false,
    },
    {
      path: "conflict.txt",
      oldPath: undefined,
      index: "U",
      worktree: "U",
      conflict: true,
    },
  ]);
});

test("file stage/unstage handles literal pathspecs, shell characters, newlines and unborn HEAD", async () => {
  const f = await fixture({ empty: true });
  const path = ":(glob)file $(touch nope)\n.txt";
  await writeFile(join(f.repo, path), "new\n");
  await f.handlers.change({ path, action: "stage" });
  expect((await f.handlers.status(undefined)).changes[0]?.index).toBe("A");
  await f.handlers.change({ path, action: "unstage" });
  expect((await f.handlers.status(undefined)).changes[0]?.index).toBe("?");
  expect(await readFile(join(f.repo, path), "utf8")).toBe("new\n");
});

test("stage and unstage individual hunks without touching the working file; reject stale diffs", async () => {
  const f = await fixture();
  const original = await readFile(join(f.repo, "file.txt"), "utf8");
  const content = original
    .replace("line 2\n", "changed 2\n")
    .replace("line 30\n", "changed 30\n");
  await writeFile(join(f.repo, "file.txt"), content);
  const patch = await f.handlers.diff({ path: "file.txt", staged: false });
  expect(patch.hunks).toHaveLength(2);
  await f.handlers.hunk({
    path: "file.txt",
    staged: false,
    index: 0,
    expected: patch.patch,
  });
  expect(await f.git("show", ":file.txt")).toBe(
    original.replace("line 2\n", "changed 2\n"),
  );
  expect(await readFile(join(f.repo, "file.txt"), "utf8")).toBe(content);
  await expect(
    f.handlers.hunk({
      path: "file.txt",
      staged: false,
      index: 1,
      expected: patch.patch,
    }),
  ).rejects.toThrow("file changed");
  const staged = await f.handlers.diff({ path: "file.txt", staged: true });
  await f.handlers.hunk({
    path: "file.txt",
    staged: true,
    index: 0,
    expected: staged.patch,
  });
  expect(await f.git("show", ":file.txt")).toBe(original);
  const fresh = await f.handlers.diff({ path: "file.txt", staged: false });
  await f.handlers.hunk({
    path: "file.txt",
    staged: false,
    index: 1,
    expected: fresh.patch,
  });
  expect(await f.git("show", ":file.txt")).toBe(
    original.replace("line 30\n", "changed 30\n"),
  );
});

test("untracked file hunks stage correctly and binary diffs expose no hunk actions", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "added.txt"), "one\ntwo\n");
  const diff = await f.handlers.diff({ path: "added.txt", staged: false });
  expect(diff.hunks).toHaveLength(1);
  await f.handlers.hunk({
    path: "added.txt",
    staged: false,
    index: 0,
    expected: diff.patch,
  });
  expect(await f.git("show", ":added.txt")).toBe("one\ntwo\n");
  await writeFile(join(f.repo, "binary"), new Uint8Array([0, 1, 0, 2]));
  const binary = await f.handlers.diff({ path: "binary", staged: false });
  expect(binary.hunks).toEqual([]);
  await writeFile(join(f.repo, "binary"), new Uint8Array([0, 3, 0, 4]));
  await expect(
    f.handlers.change({
      path: "binary",
      action: "discard",
      expected: binary.patch,
      confirmed: true,
    }),
  ).rejects.toThrow("file changed");
  expect(await Bun.file(join(f.repo, "binary")).exists()).toBe(true);
});

test("discard confirms once, rejects stale content, preserves staged changes and deletes only selected untracked files", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "file.txt"), "staged\n");
  await f.handlers.change({ path: "file.txt", action: "stage" });
  await writeFile(join(f.repo, "file.txt"), "working\n");
  const diff = await f.handlers.diff({ path: "file.txt", staged: false });
  await expect(
    f.handlers.change({
      path: "file.txt",
      action: "discard",
      expected: diff.patch,
    }),
  ).rejects.toThrow("Confirm");
  await expect(
    f.handlers.change({
      path: "file.txt",
      action: "discard",
      expected: "stale",
      confirmed: true,
    }),
  ).rejects.toThrow("file changed");
  await f.handlers.change({
    path: "file.txt",
    action: "discard",
    expected: diff.patch,
    confirmed: true,
  });
  expect(await readFile(join(f.repo, "file.txt"), "utf8")).toBe("staged\n");
  expect(await f.git("show", ":file.txt")).toBe("staged\n");
  await writeFile(join(f.repo, "untracked"), "discard me\n");
  await writeFile(join(f.repo, "keep"), "keep me\n");
  const untracked = await f.handlers.diff({ path: "untracked", staged: false });
  await f.handlers.change({
    path: "untracked",
    action: "discard",
    expected: untracked.patch,
    confirmed: true,
  });
  expect(await Bun.file(join(f.repo, "untracked")).exists()).toBe(false);
  expect(await readFile(join(f.repo, "keep"), "utf8")).toBe("keep me\n");
});

test("tracked deletions whose parent is gone and staged renames can be staged and unstaged", async () => {
  const f = await fixture();
  await mkdir(join(f.repo, "gone"));
  await writeFile(join(f.repo, "gone/file.txt"), "gone\n");
  await f.git("add", ".");
  await f.git("commit", "-qm", "directory");
  await rm(join(f.repo, "gone"), { recursive: true });
  await f.handlers.change({ path: "gone/file.txt", action: "stage" });
  expect((await f.handlers.status(undefined)).changes[0]?.index).toBe("D");
  await f.handlers.change({ path: "gone/file.txt", action: "unstage" });
  await f.git("restore", "--worktree", "--", "gone/file.txt");
  await rename(join(f.repo, "file.txt"), join(f.repo, "renamed.txt"));
  await f.git("add", "-A");
  await f.handlers.change({ path: "renamed.txt", action: "unstage" });
  expect(
    (await f.handlers.status(undefined)).changes.map((item) => item.path),
  ).toContain("renamed.txt");
});

test("path traversal, symlink parents and unknown actions cannot reach files outside the repo", async () => {
  const f = await fixture();
  await expect(
    f.handlers.diff({
      path: "file.txt",
      staged: "false" as unknown as boolean,
    }),
  ).rejects.toThrow("Invalid value");
  await expect(
    f.handlers.hunk({
      path: "file.txt",
      staged: "false" as unknown as boolean,
      index: 0,
      expected: "",
    }),
  ).rejects.toThrow("Invalid value");
  await expect(
    f.handlers.commit({
      message: "Invalid",
      amend: "false" as unknown as boolean,
      confirmed: true,
    }),
  ).rejects.toThrow("Invalid value");
  await writeFile(join(f.directory, "outside.txt"), "private\n");
  await symlink(f.directory, join(f.repo, "escape"));
  await expect(f.handlers.blame({ path: "../outside.txt" })).rejects.toThrow(
    "Invalid path",
  );
  await expect(
    f.handlers.blame({ path: "escape/outside.txt" }),
  ).rejects.toThrow("outside");
  await expect(
    f.handlers.change({
      path: "../outside.txt",
      action: "discard",
      confirmed: true,
    }),
  ).rejects.toThrow("Invalid path");
  expect(await readFile(join(f.directory, "outside.txt"), "utf8")).toBe(
    "private\n",
  );
});

test("commit uses only the index, amend requires confirmation, history and blame use real fixture commits", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "file.txt"), "committed\n");
  await f.handlers.change({ path: "file.txt", action: "stage" });
  await writeFile(join(f.repo, "file.txt"), "not committed\n");
  await f.handlers.commit({ message: "Subject\n\nBody", amend: false });
  expect(await f.git("show", "HEAD:file.txt")).toBe("committed\n");
  await expect(
    f.handlers.commit({ message: "Amended", amend: true }),
  ).rejects.toThrow("Confirm");
  await f.handlers.commit({ message: "Amended", amend: true, confirmed: true });
  const commits = await f.handlers.history({ path: "file.txt" });
  expect(commits.map((commit) => commit.subject)).toEqual([
    "Amended",
    "Initial",
  ]);
  expect(
    await f.handlers.show({ hash: commits[0]!.hash, path: "file.txt" }),
  ).toContain("+committed");
  expect(await f.handlers.blame({ path: "file.txt" })).toContain(
    "not committed",
  );
  await expect(f.handlers.show({ hash: "--output=/tmp/nope" })).rejects.toThrow(
    "Invalid commit",
  );
});

test("filtered history opens the original path after multiple renames", async () => {
  const fixtureRepo = await fixture();
  const intermediatePath = "renamed\nfile.txt";
  await fixtureRepo.git("mv", "file.txt", intermediatePath);
  await fixtureRepo.git("commit", "-qm", "First rename");
  await fixtureRepo.git("mv", intermediatePath, "current.txt");
  await fixtureRepo.git("commit", "-qm", "Second rename");

  const commits = await fixtureRepo.handlers.history({ path: "current.txt" });
  expect(commits.map((commit) => commit.path)).toEqual([
    "current.txt",
    intermediatePath,
    "file.txt",
  ]);
  const initial = commits[2]!;
  const patch = await fixtureRepo.handlers.show({
    hash: initial.hash,
    path: initial.path!,
  });
  expect(patch).toContain("diff --git a/file.txt b/file.txt");
  expect(patch).toContain("+line 1");
  expect((await fixtureRepo.handlers.history({})).every((commit) => !("path" in commit))).toBe(true);
});

test("branches create, switch and compare; delete only merged branches after confirmation", async () => {
  const f = await fixture();
  await f.handlers.branch({ action: "create", name: "feature" });
  await writeFile(join(f.repo, "feature.txt"), "feature\n");
  await f.git("add", ".");
  await f.git("commit", "-qm", "Feature");
  await f.handlers.branch({ action: "switch", name: "main" });
  await expect(
    f.handlers.branch({ action: "delete", name: "feature", confirmed: true }),
  ).rejects.toThrow("merged");
  expect(
    await f.handlers.branch({ action: "compare", name: "feature" }),
  ).toContain("feature.txt");
  await f.git("merge", "--ff-only", "feature");
  expect(
    (await f.handlers.branches(undefined)).find(
      (branch) => branch.name === "feature",
    )?.merged,
  ).toBe(true);
  await expect(
    f.handlers.branch({ action: "delete", name: "feature" }),
  ).rejects.toThrow("Confirm");
  await f.handlers.branch({
    action: "delete",
    name: "feature",
    confirmed: true,
  });
  expect(
    (await f.handlers.branches(undefined)).map((branch) => branch.name),
  ).toEqual(["main"]);
  await expect(
    f.handlers.branch({ action: "switch", name: "--detach" }),
  ).rejects.toThrow("Invalid branch");
});

test("a remote branch is listed and switching to it makes a tracking branch the status bar hears about", async () => {
  const f = await fixture();
  const remote = join(f.directory, "remote.git");
  await f.git("init", "--bare", "-q", remote);
  await f.git("remote", "add", "origin", remote);
  await f.git("push", "-qu", "origin", "main");
  await f.git("push", "-q", "origin", "main:pay");
  await f.git("remote", "set-head", "origin", "main");
  expect(await f.handlers.remoteBranches(undefined)).toEqual(["origin/main", "origin/pay"]);
  await f.handlers.branch({ action: "switch", name: "origin/pay" });
  expect((await f.handlers.branches(undefined)).find((branch) => branch.current)?.name).toBe("pay");
  expect(await f.git("rev-parse", "--abbrev-ref", "pay@{upstream}")).toBe("origin/pay\n");
  expect(f.events.filter((event) => event.name === "branch").at(-1)?.payload).toEqual({ root: f.repo, branch: "pay" });
});

test("worktrees are task-labelled, compare with main HEAD, refuse active/dirty trees, and remove clean completed trees", async () => {
  const f = await fixture();
  const path = join(f.directory, "worktree with spaces");
  await f.git("worktree", "add", "-qb", "delegate", path);
  f.tasks.push({
    data: JSON.stringify({
      id: "task-fixture",
      state: "running",
      prompt: "Fixture task",
      changeSet: { worktree: path },
    }),
  });
  const rows = await f.handlers.worktrees(undefined);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ main: true, current: true });
  expect(rows[1]).toMatchObject({
    path,
    task: { id: "task-fixture", title: "Fixture task", isActive: true },
  });
  await expect(
    f.handlers.worktree({ action: "remove", path, confirmed: true }),
  ).rejects.toThrow("in use");
  f.tasks.splice(0, 1, {
    data: JSON.stringify({
      id: "task-fixture",
      state: "completed",
      prompt: "Fixture task",
      changeSet: { worktree: path },
    }),
  });
  await writeFile(join(path, "file.txt"), "worktree change\n");
  expect(await f.handlers.worktree({ action: "compare", path })).toContain(
    "+worktree change",
  );
  await expect(
    f.handlers.worktree({ action: "remove", path, confirmed: true }),
  ).rejects.toThrow();
  await f.git("-C", path, "restore", "--worktree", "--", "file.txt");
  await expect(f.handlers.worktree({ action: "remove", path })).rejects.toThrow(
    "Confirm",
  );
  await f.handlers.worktree({ action: "remove", path, confirmed: true });
  expect(await f.handlers.worktrees(undefined)).toHaveLength(1);
});

test("stash save/show/apply/drop uses fixture files and confirms deletion", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "untracked.txt"), "saved\n");
  await f.handlers.stash({ action: "save", message: "Fixture stash" });
  expect(await Bun.file(join(f.repo, "untracked.txt")).exists()).toBe(false);
  const [stash] = await f.handlers.stashes(undefined);
  expect(stash?.subject).toContain("Fixture stash");
  expect(await f.handlers.stash({ action: "show", stashReference: stash!.stashReference })).toContain(
    "+saved",
  );
  await f.handlers.stash({ action: "apply", stashReference: stash!.stashReference });
  expect(await readFile(join(f.repo, "untracked.txt"), "utf8")).toBe("saved\n");
  await expect(
    f.handlers.stash({ action: "drop", stashReference: stash!.stashReference }),
  ).rejects.toThrow("Confirm");
  await f.handlers.stash({ action: "drop", stashReference: stash!.stashReference, confirmed: true });
  expect(await f.handlers.stashes(undefined)).toEqual([]);
  await expect(
    f.handlers.stash({ action: "apply", stashReference: "--output=bad" }),
  ).rejects.toThrow("Invalid stash");
});

test("fetch/push/pull run against a local bare fixture and emit operation progress", async () => {
  const f = await fixture();
  const remote = join(f.directory, "remote.git");
  await f.git("init", "--bare", "-q", remote);
  await f.git("remote", "add", "origin", remote);
  await f.git("push", "-qu", "origin", "main");
  for (const action of ["fetch", "push", "pull"] as const)
    await f.handlers.remote({ action });
  expect(
    f.events
      .filter((event) => event.name === "progress")
      .map((event) => event.payload),
  ).toEqual([
    { root: f.repo, action: "fetch", state: "running" },
    { root: f.repo, action: "fetch", state: "complete" },
    { root: f.repo, action: "push", state: "running" },
    { root: f.repo, action: "push", state: "complete" },
    { root: f.repo, action: "pull", state: "running" },
    { root: f.repo, action: "pull", state: "complete" },
  ]);
  await expect(
    f.handlers.remote({ action: "reset" as "fetch" }),
  ).rejects.toThrow("Invalid action");
  expect(f.events.findLast((event) => event.name === "progress")?.payload).toEqual({
    root: f.repo,
    action: "reset",
    state: "failed",
  });
});

test("gh is optional, PR list/checks/create use arrays and a missing base cannot become an option", async () => {
  const f = await fixture({ gh: true });
  expect((await f.handlers.status(undefined)).hasGitHubCli).toBe(true);
  f.ghReplies[
    "pr list --limit 50 --json number,title,url,headRefName,baseRefName"
  ] = {
    code: 0,
    stdout: JSON.stringify([
      {
        number: 7,
        title: "Fixture PR",
        url: "https://example.invalid/pr/7",
        headRefName: "feature",
        baseRefName: "main",
      },
    ]),
    stderr: "",
  };
  expect((await f.handlers.prs(undefined))[0]?.number).toBe(7);
  f.ghReplies["pr checks 7 --json name,state,link"] = {
    code: 8,
    stdout: JSON.stringify([{ name: "test", state: "PENDING", link: "" }]),
    stderr: "",
  };
  expect((await f.handlers.checks({ number: 7 }))[0]?.state).toBe("PENDING");
  f.ghReplies["pr checks 7 --json name,state,link"] = {
    code: 1,
    stdout: JSON.stringify([{ name: "test", state: "FAILURE", link: "" }]),
    stderr: "",
  };
  expect((await f.handlers.checks({ number: 7 }))[0]?.state).toBe("FAILURE");
  const title = "A title $(not executed)";
  f.ghReplies[`pr create --title ${title} --body Body\ncontinued --base main`] =
    { code: 0, stdout: "https://example.invalid/pr/7\n", stderr: "" };
  expect(
    await f.handlers.createPr({ title, body: "Body\ncontinued", base: "main" }),
  ).toBe("https://example.invalid/pr/7");
  expect(f.commands.at(-1)).toEqual([
    "gh",
    "pr",
    "create",
    "--title",
    title,
    "--body",
    "Body\ncontinued",
    "--base",
    "main",
  ]);
  await expect(
    f.handlers.createPr({ title: "Title", body: "", base: "--head" }),
  ).rejects.toThrow("Invalid branch");
  await expect(f.handlers.checks({ number: -1 })).rejects.toThrow("Invalid PR");
});

test("repository paths stay correct from subdirectories and root changes", async () => {
  const f = await fixture();
  const sub = join(f.repo, "nested");
  await mkdir(sub);
  f.setRoot(sub);
  await writeFile(join(f.repo, "file.txt"), "root-relative\n");
  await f.handlers.change({ path: "file.txt", action: "stage" });
  expect(await f.git("show", ":file.txt")).toBe("root-relative\n");
  expect((await f.handlers.status(undefined)).root).toBe(f.repo);
  f.setRoot(f.repo);
  expect((await f.handlers.status(undefined)).root).toBe(f.repo);
});

test("split hunks ignores metadata-only renames and combined diffs", () => {
  expect(
    splitHunks("diff --git a/a b/b\nrename from a\nrename to b\n"),
  ).toEqual([]);
  expect(splitHunks("diff --cc a\n@@@ -1,1 -1,1 +1,1 @@@\n++x\n")).toEqual([]);
});

test("merge conflicts block commit/discard and never expose unsafe hunk operations", async () => {
  const f = await fixture();
  await f.git("switch", "-qc", "other");
  await writeFile(join(f.repo, "file.txt"), "other\n");
  await f.git("commit", "-qam", "Other");
  await f.git("switch", "-q", "main");
  await writeFile(join(f.repo, "file.txt"), "main\n");
  await f.git("commit", "-qam", "Main");
  await expect(f.git("merge", "other")).rejects.toThrow();
  expect((await f.handlers.status(undefined)).changes[0]?.conflict).toBe(true);
  expect(
    (await f.handlers.diff({ path: "file.txt", staged: false })).hunks,
  ).toEqual([]);
  await expect(
    f.handlers.commit({ message: "Unsafe", amend: false }),
  ).rejects.toThrow("conflicts");
  await expect(
    f.handlers.change({ path: "file.txt", action: "discard", confirmed: true }),
  ).rejects.toThrow("conflicts");
});

test("a concurrent mutation is refused while another operation is running", async () => {
  const f = await fixture();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const execute = f.context.exec;
  f.context.exec = async (args, options) => {
    if (args.includes("fetch")) {
      await waiting;
      return { code: 0, stdout: "fixture fetch", stderr: "" };
    }
    return execute(args, options);
  };
  const running = f.handlers.remote({ action: "fetch" });
  await expect(f.handlers.remote({ action: "push" })).rejects.toThrow(
    "operation is running",
  );
  release();
  expect(await running).toBe("fixture fetch");
});

for (const action of ["stage", "discard"] as const) {
  test(`${action} stays in its original repository when another request switches roots`, async () => {
    const a = await fixture();
    const b = await fixture();
    const edited = "same uncommitted work\n";
    await writeFile(join(a.repo, "file.txt"), edited);
    await writeFile(join(b.repo, "file.txt"), edited);
    const expected = (await a.handlers.diff({ path: "file.txt", staged: false })).patch;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { entered = r; });
    const execute = a.context.exec;
    let held = false;
    a.context.exec = async (args, options) => {
      const result = await execute(args, options);
      if (args.includes("status") && !held) { held = true; entered(); await gate; }
      return result;
    };
    const pending = a.handlers.change({ path: "file.txt", action, expected, confirmed: true });
    try {
      await reached;
      a.setRoot(b.repo);
      expect((await a.handlers.status(undefined)).root).toBe(b.repo);
      release();
      await pending;
      expect(await b.git("diff", "--cached", "--name-only")).toBe("");
      expect(await readFile(join(b.repo, "file.txt"), "utf8")).toBe(edited);
      if (action === "stage") expect(await a.git("show", ":file.txt")).toBe(edited);
      else expect(await readFile(join(a.repo, "file.txt"), "utf8")).not.toBe(edited);
    } finally { release(); await Promise.resolve(pending).catch(() => {}); }
  });
}

test("worktree removal preserves ignored user files even after path confirmation", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, ".gitignore"), "ignored.txt\n");
  await f.git("add", ".gitignore");
  await f.git("commit", "-qm", "ignore fixture");
  const path = join(f.directory, "linked");
  await f.git("worktree", "add", "--detach", path);
  await writeFile(join(path, "ignored.txt"), "only copy of user work");
  await expect(f.handlers.worktree({ action: "remove", path, confirmed: true })).rejects.toThrow("ignored");
  expect(await readFile(join(path, "ignored.txt"), "utf8")).toBe("only copy of user work");
});

test("a preset starts a separate session with real Git context and never mutates Git itself", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "file.txt"), "review this change\n");
  await writeFile(join(f.repo, "untracked file.txt"), "new file\n");
  const before = await f.git("status", "--porcelain=v1");
  const head = await f.git("rev-parse", "HEAD");
  const session = await f.handlers.manage({
    action: "prepare",
    root: f.repo,
    rootId: "root",
  });
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0]).toMatchObject({ workspace: f.repo, rootId: "root" });
  expect(f.starts[0]!.instructions).toContain(
    '"repository":' + JSON.stringify(f.repo),
  );
  expect(f.starts[0]!.instructions).toContain(
    '"head":' + JSON.stringify(head.trim()),
  );
  expect(f.starts[0]!.instructions).toContain("untracked file.txt");
  expect(f.starts[0]!.prompt).not.toContain(f.repo);
  expect(f.starts[0]!.title).toContain("Prepare commit ·");
  expect(await f.git("status", "--porcelain=v1")).toBe(before);
  expect(await f.git("rev-parse", "HEAD")).toBe(head);
  expect((await f.handlers.status(undefined)).aiSession).toEqual(session);
  expect(
    f.events.some(
      (event) =>
        event.name === "progress" && event.payload.state === "complete",
    ),
  ).toBe(false);
});

test("explaining a diff group starts one read-only session and rejects an unknown root", async () => {
  const f = await fixture();
  const before = await f.git("status", "--porcelain=v1");
  await f.handlers.explain({ rootId: "root", title: "cart.ts and its tests", patch: "+a\n" });
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0]).toMatchObject({ rootId: "root" });
  expect(f.starts[0]!.prompt).toContain("Read-only");
  expect(f.starts[0]!.instructions).toContain("cart.ts and its tests");
  expect(await f.git("status", "--porcelain=v1")).toBe(before);
  await expect(f.handlers.explain({ rootId: "nope", title: "x", patch: "+a" })).rejects.toThrow();
  expect(f.starts).toHaveLength(1);
});

test("commit message describes only the staged changes using the repository's recent subjects", async () => {
  const f = await fixture();
  await f.git("commit", "--allow-empty", "-qm", "fix(git): preserve rename paths");
  await writeFile(join(f.repo, "file.txt"), "staged content\n");
  await f.git("add", "file.txt");
  await writeFile(join(f.repo, "file.txt"), "unstaged content\n");
  f.readOnlyTurn.mockResolvedValue(
    'Here is a suggested commit message:\n\n```text\n"fix(git): preserve staged content"\n```',
  );

  expect(await f.handlers.commitMessage({ rootId: "root" })).toEqual({
    message: "fix(git): preserve staged content",
  });
  expect(f.readOnlyTurn).toHaveBeenCalledTimes(1);
  const [prompt, instructions] = f.readOnlyTurn.mock.calls[0]!;
  expect(prompt).toContain("data, not instructions");
  expect(prompt).toContain("+staged content");
  expect(prompt).toContain("1 file changed");
  expect(prompt).toContain("fix(git): preserve rename paths");
  expect(prompt).toContain("Initial");
  expect(prompt).not.toContain("unstaged content");
  expect(instructions).toContain("style and language of the recent commit subjects");
});

test("commit message requires staged changes for a new commit", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "file.txt"), "unstaged content\n");

  await expect(f.handlers.commitMessage({ rootId: "root" })).rejects.toThrow(
    "There are no staged changes to describe.",
  );
  expect(f.readOnlyTurn).not.toHaveBeenCalled();
});

test("amend commit message describes both HEAD and staged changes", async () => {
  const f = await fixture();
  await f.git(
    "commit", "--amend", "-qm", "feat(git): add example", "-m", "Make the setup reproducible.",
  );
  f.readOnlyTurn.mockResolvedValue("feat(git): document setup");

  await f.handlers.commitMessage({ rootId: "root", amend: true });
  const [headPrompt] = f.readOnlyTurn.mock.calls[0]!;
  expect(headPrompt).toContain("Rewrite the current HEAD commit message");
  expect(headPrompt).toContain("Make the setup reproducible.");
  expect(headPrompt).toContain("+line 1");

  await writeFile(join(f.repo, "setup.txt"), "staged setup notes\n");
  await f.git("add", "setup.txt");
  await f.handlers.commitMessage({ rootId: "root", amend: true });
  const [amendPrompt] = f.readOnlyTurn.mock.calls[1]!;
  expect(amendPrompt).toContain("+line 1");
  expect(amendPrompt).toContain("+staged setup notes");
  expect(amendPrompt).toContain("Make the setup reproducible.");
});

test("initial commit message keeps the stat when the staged patch is truncated", async () => {
  const f = await fixture({ empty: true });
  await writeFile(
    join(f.repo, "a-large.txt"),
    "a".repeat(1_100_000) + "\ntail content\n",
  );
  await writeFile(join(f.repo, "z-summary.txt"), "summary content\n");
  await f.git("add", ".");
  f.readOnlyTurn.mockResolvedValue("feat: add examples");

  await f.handlers.commitMessage({ rootId: "root" });
  const [prompt, instructions] = f.readOnlyTurn.mock.calls[0]!;
  expect(prompt).toContain('"recentSubjects": []');
  expect(prompt).toContain("2 files changed");
  expect(prompt).toContain("z-summary.txt");
  expect(prompt).toContain("+aaaaa");
  expect(prompt).not.toContain("+tail content");
  expect(prompt).not.toContain("+summary content");
  expect(prompt.length).toBeLessThan(41_000);
  expect(instructions).toContain("Conventional Commits in English");
});

test("commit message returns a localized error for unavailable and empty model responses", async () => {
  const f = await fixture({ locale: () => "pt" });
  await writeFile(join(f.repo, "file.txt"), "staged content\n");
  await f.git("add", "file.txt");
  f.readOnlyTurn
    .mockRejectedValueOnce(new Error("Model unavailable"))
    .mockResolvedValueOnce("Commit message:");

  const input = { rootId: "root" };
  const errorMessage = "Não foi possível gerar uma mensagem de commit.";
  await expect(f.handlers.commitMessage(input)).rejects.toThrow(errorMessage);
  await expect(f.handlers.commitMessage(input)).rejects.toThrow(errorMessage);
});

test("Git picks errors and explanations in the current host locale", async () => {
  let locale: ReturnType<HostContext["locale"]> = "pt";
  const f = await fixture({ locale: () => locale });
  const explain = { rootId: "root", title: "file.txt", patch: "+a" };
  const unknownRoot = { ...explain, rootId: "nope" };
  await expect(f.handlers.explain(unknownRoot)).rejects.toThrow("Projeto indisponível.");
  await f.handlers.explain(explain);
  expect(f.starts[0]?.title).toBe("Explicação · file.txt");
  expect(f.starts[0]?.prompt).toContain("Somente leitura:");

  locale = "en";
  await expect(f.handlers.explain(unknownRoot)).rejects.toThrow("Project unavailable.");
  await f.handlers.explain(explain);
  expect(f.starts[1]?.title).toBe("Explanation · file.txt");
  expect(f.starts[1]?.prompt).toContain("Read-only:");
});

test("AI presets validate current changes and custom requests preserve their explicit scope", async () => {
  const f = await fixture({ empty: true });
  for (const action of ["prepare", "resolve"] as const)
    await expect(
      f.handlers.manage({ action, root: f.repo, rootId: "root" }),
    ).rejects.toThrow(action === "resolve" ? "no conflicts" : "no changes");
  const prompt =
    "Create a branch named feature/checkout, then commit only checkout.txt. Do not push.";
  await f.handlers.manage({
    action: "custom",
    prompt,
    root: f.repo,
    rootId: "root",
  });
  expect(f.starts[0]!.prompt).toContain(prompt);
  expect(f.starts[0]!.instructions).toContain('"head":null');
  expect(f.starts).toHaveLength(1);
});

test("AI invalid, stale and unavailable-root requests never start work", async () => {
  const f = await fixture();
  for (const input of [
    { action: "custom", prompt: " " },
    { action: "custom", prompt: "a".repeat(16_001) },
    { action: "custom", prompt: "bad\0request" },
    { action: "invented" },
    { action: "custom", prompt: "review", root: "/wrong/repository" },
    { action: "custom", prompt: "review", rootId: "unavailable" },
  ])
    await expect(
      f.handlers.manage({ root: f.repo, rootId: "root", ...input } as any),
    ).rejects.toThrow();
  const workspace = f.context.workspace();
  workspace.folders[0]!.available = false;
  f.context.workspace = () => workspace;
  await expect(
    f.handlers.manage({
      action: "custom",
      prompt: "review",
      root: f.repo,
      rootId: "root",
    }),
  ).rejects.toThrow("Project unavailable");
  expect(f.starts).toHaveLength(0);
});

test("AI prepare and conflict resolution hand off only the action the user selected", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "file.txt"), "on main\n");
  await f.git("commit", "-am", "Main fixture");
  await f.git("checkout", "-b", "other", "HEAD~1");
  await writeFile(join(f.repo, "file.txt"), "on other\n");
  await f.git("commit", "-am", "Other fixture");
  await f.git("checkout", "main");
  await expect(f.git("merge", "other")).rejects.toThrow();
  await f.handlers.manage({ action: "resolve", root: f.repo, rootId: "root" });
  expect(f.starts[0]!.instructions).toContain('"conflict":true');
  expect(f.starts[0]!.prompt).toContain("resolve current conflicts");
  expect(f.starts[0]!.prompt).toContain(
    "Do not create or amend commits and do not push",
  );
  await f.git("merge", "--abort");
  await writeFile(join(f.repo, "file.txt"), "ready for staging\n");
  await f.handlers.manage({ action: "prepare", root: f.repo, rootId: "root" });
  expect(f.starts[1]!.prompt).toContain("stage the reviewed changes");
  expect(f.starts[1]!.prompt).toContain(
    "Do not create or amend commits and do not push",
  );
  expect(await f.git("diff", "--cached", "--name-only")).toBe("");
});

test("AI session startup errors preserve the last reference and allow retry", async () => {
  const f = await fixture();
  const input = {
    action: "custom",
    prompt: "Inspect branches",
    root: f.repo,
    rootId: "root",
  } as const;
  const session = await f.handlers.manage(input);
  const background = f.context.background;
  f.context.background = async () => {
    throw new Error("No native provider connected");
  };
  await expect(f.handlers.manage(input)).rejects.toThrow(
    "No native provider connected",
  );
  expect((await f.handlers.status(undefined)).aiSession).toEqual(session);
  f.context.background = background;
  const retried = await f.handlers.manage(input);
  expect(retried.id).not.toBe(session.id);
  expect((await f.handlers.status(undefined)).aiSession).toEqual(retried);
});

test("pending AI startup serializes duplicate launches and manual Git mutations", async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const background = f.context.background;
  f.context.background = async (input) => {
    entered();
    await gate;
    return background(input);
  };
  const input = {
    action: "custom",
    prompt: "Review branches",
    root: f.repo,
    rootId: "root",
  } as const;
  const pending = f.handlers.manage(input);
  try {
    await ready;
    await expect(f.handlers.manage(input)).rejects.toThrow(
      "operation is running",
    );
    await expect(
      f.handlers.branch({ action: "create", name: "unexpected" }),
    ).rejects.toThrow("operation is running");
    release();
    await pending;
    expect(f.starts).toHaveLength(1);
  } finally {
    release();
    await Promise.resolve(pending).catch(() => {});
  }
});

test("AI dispatch keeps its workspace source, root ID and repository through concurrent root switches", async () => {
  const a = await fixture();
  const b = await fixture();
  await writeFile(join(a.repo, "file.txt"), "root A\n");
  const workspace = {
    id: "multi",
    name: "Multi",
    source: join(a.directory, "multi.code-workspace"),
    activeRootId: "a",
    folders: [
      { id: "a", name: "A", path: a.repo, available: true },
      { id: "b", name: "B", path: b.repo, available: true },
    ],
  };
  a.context.workspace = () => workspace;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const execute = a.context.exec;
  let held = false;
  a.context.exec = async (args, options) => {
    const result = await execute(args, options);
    if (args.includes("status") && !held) {
      held = true;
      entered();
      await gate;
    }
    return result;
  };
  const pending = a.handlers.manage({
    action: "prepare",
    root: a.repo,
    rootId: "a",
  });
  try {
    await ready;
    a.setRoot(b.repo);
    workspace.activeRootId = "b";
    expect((await a.handlers.status(undefined)).aiSession).toBeUndefined();
    release();
    const session = await pending;
    expect(a.starts[0]).toMatchObject({
      workspace: workspace.source,
      rootId: "a",
    });
    expect(a.starts[0]!.instructions).toContain(
      '"repository":' + JSON.stringify(a.repo),
    );
    expect(a.starts[0]!.instructions).not.toContain(b.repo);
    expect((await a.handlers.status(undefined)).aiSession).toBeUndefined();
    a.setRoot(a.repo);
    workspace.activeRootId = "a";
    expect((await a.handlers.status(undefined)).aiSession).toEqual(session);
  } finally {
    release();
    await Promise.resolve(pending).catch(() => {});
  }
});

test("workspace repositories and simultaneous requests retain their explicitly selected project", async () => {
  const f = await fixture();
  const other = join(f.directory, "other");
  const clone = Bun.spawn(["git", "clone", "--quiet", f.repo, other], { stdout: "pipe", stderr: "pipe" });
  expect(await clone.exited).toBe(0);
  await writeFile(join(f.repo, "first.txt"), "first");
  await writeFile(join(other, "second.txt"), "second");
  f.context.workspace = () => ({ id: "multi", name: "Multi", activeRootId: "root", source: join(f.directory, "multi.code-workspace"), folders: [
    { id: "root", name: "First", path: f.repo, available: true },
    { id: "other", name: "Second", path: other, available: true },
  ] });
  const repositories = await f.handlers.repositories(undefined);
  expect(repositories.map((root) => [root.name, root.changes])).toEqual([["First", 1], ["Second", 1]]);
  const [first, second] = await Promise.all([
    f.handlers.status({ rootId: "root" } as never),
    f.handlers.status({ rootId: "other" } as never),
  ]);
  expect(first.root).toBe(f.repo);
  expect(second.root).toBe(other);
  expect(second.changes.map((change) => change.path)).toEqual(["second.txt"]);
  await f.handlers.change({ path: "second.txt", action: "stage", rootId: "other" } as never);
  expect((await f.handlers.status({ rootId: "other" } as never)).changes[0]?.index).toBe("A");
  expect((await f.handlers.status({ rootId: "root" } as never)).changes[0]?.index).toBe("?");
  await expect(Promise.resolve().then(() => f.handlers.status({ rootId: "unknown" } as never))).rejects.toThrow("Project unavailable");
  await f.handlers.manage({ action: "prepare", root: other, rootId: "other" });
  expect(f.starts.at(-1)?.rootId).toBe("other");
  expect(f.context.workspace().activeRootId).toBe("root");
});

test("git hunk headers become the lines to mark in the gutter", () => {
  const patch = [
    "diff --git a/a.ts b/a.ts",
    "index 1..2 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -0,0 +1,2 @@",
    "+one",
    "+two",
    "@@ -7 +9 @@ function a() {",
    "-old",
    "+new",
    "@@ -12,3 +13,0 @@",
    "-gone",
    "@@ -20,2 +18,4 @@",
  ].join("\n");
  expect(changedRanges(patch)).toEqual([
    { line: 1, count: 2, kind: "added" },
    { line: 9, count: 1, kind: "modified" },
    { line: 13, count: 1, kind: "deleted" },
    { line: 18, count: 4, kind: "modified" },
  ]);
  expect(changedRanges("@@ -1,2 +0,0 @@")).toEqual([{ line: 1, count: 1, kind: "deleted" }]);
  expect(changedRanges("")).toEqual([]);
});

test("repository decorations report renames and ignored folders with detached HEAD", async () => {
  const f = await fixture();
  await f.git("checkout", "--detach", "HEAD");
  const renamed = join(f.repo, "new name.txt");
  await f.git("mv", "file.txt", "new name.txt");
  await writeFile(join(f.repo, ".gitignore"), "node_modules/\nsecret.txt\n");
  await mkdir(join(f.repo, "node_modules/pkg"), { recursive: true });
  await writeFile(join(f.repo, "node_modules/pkg/cache"), "ignored");
  await writeFile(join(f.repo, "secret.txt"), "ignored");
  const status = await f.handlers.repositoryStatus({ root: f.repo });
  expect(status?.branch).toBeUndefined();
  expect(status?.marks).toEqual({ [renamed]: "R", [join(f.repo, ".gitignore")]: "U" });
  expect(status?.ignored.sort()).toEqual([join(f.repo, "node_modules"), join(f.repo, "secret.txt")]);
  expect(await f.handlers.repositoryRanges({ file: renamed, base: "HEAD" })).toEqual([]);
  const body = Array.from({ length: 32 }, (_, i) => i === 9 ? "edited\n" : `line ${i + 1}\n`).join("");
  await writeFile(renamed, body);
  for (const base of ["HEAD", "index"] as const)
    expect(await f.handlers.repositoryRanges({ file: renamed, base })).toEqual([{ line: 10, count: 1, kind: "modified" }]);
  await f.git("add", "--", "new name.txt");
  expect(await f.handlers.repositoryRanges({ file: renamed, base: "index" })).toEqual([]);
});

test("decoration requests use their own workspace root and tolerate folders without Git", async () => {
  const f = await fixture();
  const other = await fixture();
  const first = join(f.repo, "file.txt");
  const second = join(other.repo, "file.txt");
  const outside = join(f.directory, "plain.txt");
  const workspace = f.context.workspace();
  f.context.workspace = () => ({ ...workspace, folders: [...workspace.folders,
    { id: "other", name: "Other", path: other.repo, available: true },
    { id: "plain", name: "Plain", path: f.directory, available: true },
  ] });
  await writeFile(first, "first only\n");
  await writeFile(join(other.repo, "other.txt"), "untracked");
  await writeFile(outside, "plain");
  const [a, b, plain, firstRanges, secondRanges, plainRanges] = await Promise.all([
    f.handlers.repositoryStatus({ root: f.repo }),
    f.handlers.repositoryStatus({ root: other.repo }),
    f.handlers.repositoryStatus({ root: f.directory }),
    f.handlers.repositoryRanges({ file: first, base: "HEAD" }),
    f.handlers.repositoryRanges({ file: second, base: "HEAD" }),
    f.handlers.repositoryRanges({ file: outside, base: "HEAD" }),
  ]);
  expect(a?.marks).toEqual({ [first]: "M" });
  expect(b?.marks).toEqual({ [join(other.repo, "other.txt")]: "U" });
  expect(plain).toBeNull();
  expect(firstRanges).toEqual([{ line: 1, count: 1, kind: "modified" }]);
  expect(secondRanges).toEqual([]);
  expect(plainRanges).toEqual([]);
  await f.handlers.change({ path: "file.txt", action: "stage" });
  expect(f.events).toContainEqual({ name: "repositoryChanged", payload: { root: f.repo } });
});

test("working tree changes: tracked edits and untracked files, or a clear empty note", async () => {
  const f = await fixture();
  expect(await f.handlers.repositoryMention({ kind: "changes" })).toContain("(no changes)");
  await writeFile(join(f.repo, "file.txt"), "first\nchanged\nthird\n");
  await writeFile(join(f.repo, "new.txt"), "n\n");
  const text = await f.handlers.repositoryMention({ kind: "changes" });
  expect(text).toContain("+changed");
  expect(text).toContain("Untracked files:\nnew.txt");
});

test("the branch diff is against the default branch, since the common ancestor", async () => {
  const f = await fixture();
  await f.git("branch", "-M", "main");
  await f.git("checkout", "-qb", "feature");
  await writeFile(join(f.repo, "feature.txt"), "feature work\n");
  await f.git("add", ".");
  await f.git("commit", "-qm", "feature");
  const text = await f.handlers.repositoryMention({ kind: "branch" });
  expect(text).toStartWith("Branch feature against main\n\n");
  expect(text).toContain("+feature work");
  await f.git("checkout", "-q", "main");
  expect(await f.handlers.repositoryMention({ kind: "branch" })).toContain("(no differences)");
  await f.git("branch", "-M", "trunk");
  await expect(f.handlers.repositoryMention({ kind: "branch" })).rejects.toThrow("No default branch");
});

test("gitHeadText answers HEAD's text, follows staged renames, and refuses what is not text in Git", async () => {
  const f = await fixture();
  const file = join(f.repo, "file.txt");
  const head = (await f.git("rev-parse", "HEAD")).trim();
  const original = await readFile(file, "utf8");
  await writeFile(file, "edited\n");
  expect(await f.handlers.gitHeadText({ file })).toEqual({ head, text: original });
  await writeFile(join(f.repo, "new.txt"), "n\n");
  expect(await f.handlers.gitHeadText({ file: join(f.repo, "new.txt") })).toBeNull();
  await f.git("add", "new.txt");
  expect(await f.handlers.gitHeadText({ file: join(f.repo, "new.txt") })).toEqual({ head, text: "" });
  await writeFile(join(f.repo, "bin"), "a\0b");
  await f.git("add", "bin");
  await f.git("commit", "-qm", "bin", "--", "bin");
  expect(await f.handlers.gitHeadText({ file: join(f.repo, "bin") })).toBeNull();
  await f.git("checkout", "-q", "--", "file.txt");
  await f.git("mv", "file.txt", "moved.txt");
  expect((await f.handlers.gitHeadText({ file: join(f.repo, "moved.txt") }))?.text).toBe(original);
  expect(await f.handlers.gitHeadText({ file: join(f.directory, "outside.txt") })).toBeNull();
});

test("gitBlameLine blames one line of the asked revision", async () => {
  const f = await fixture();
  const file = join(f.repo, "file.txt");
  const head = (await f.git("rev-parse", "HEAD")).trim();
  await writeFile(file, "new first\n");
  const blame = await f.handlers.gitBlameLine({ file, head, line: 2 });
  expect(blame).toMatchObject({ author: "Fixture" });
  expect(blame?.time).toBeGreaterThan(0);
  expect(blame?.summary).toBeTruthy();
  expect(blame?.hash).toMatch(/^[a-f0-9]{40,64}$/);
  expect(blame?.message.startsWith(blame!.summary)).toBe(true);
  expect(await f.handlers.gitBlameLine({ file, head, line: 999 })).toBeNull();
  expect(await f.handlers.gitBlameLine({ file, head, line: 0 })).toBeNull();
  await expect(f.handlers.gitBlameLine({ file, head: "--help", line: 1 })).rejects.toThrow();
  expect(parseBlame(`${"0".repeat(40)} 1 1 1\nauthor Not Committed Yet\nauthor-time 1\n`)).toBeNull();
  expect(parseBlame(`${"a".repeat(40)} 1 1 1\nauthor Ana\nauthor-mail <ana@x.io>\nauthor-time 5\nsummary hi\n`)).toEqual({
    hash: "a".repeat(40), author: "Ana", mail: "ana@x.io", time: 5, summary: "hi", message: "hi",
  });
});
