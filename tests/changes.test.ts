import { test, expect, spyOn } from "bun:test";
import {
  chmod,
  symlink,
  readlink,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { fixture, run } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import {
  createChangeSet,
  finishChangeSet,
  incorporate,
  createCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
} from "../src/adapters/workspace/changes";
import { Store } from "../src/adapters/storage/store";
import { t } from "../src/i18n/core";
test("dirty and untracked baseline is visible to delegate; incorporation preserves original index and unrelated concurrent edits", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await writeFile(join(sandbox.repo, "main.txt"), "staged\nsecond\nthird\n");
    await run(["git", "add", "main.txt"], sandbox.repo);
    await writeFile(join(sandbox.repo, "main.txt"), "staged\nunstaged\nthird\n");
    await writeFile(join(sandbox.repo, "new.txt"), "untracked input");
    await writeFile(join(sandbox.repo, "ignored.txt"), "private");
    const indexBefore = await readFile(join(sandbox.repo, ".git/index"));
    const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
    let change = await createChangeSet(root, join(sandbox.directory, "trees"));
    expect(await readFile(join(change.worktree, "main.txt"), "utf8")).toContain(
      "unstaged",
    );
    expect(await Bun.file(join(change.worktree, "new.txt")).text()).toBe(
      "untracked input",
    );
    expect(await Bun.file(join(change.worktree, "ignored.txt")).exists()).toBe(
      false,
    );
    await writeFile(
      join(change.worktree, "main.txt"),
      "staged\nunstaged\ndelegated\n",
    );
    await writeFile(join(change.worktree, "added.txt"), "delegate output");
    change = await finishChangeSet(change);
    expect(change.patch).not.toContain("+untracked input");
    await writeFile(join(sandbox.repo, "concurrent.txt"), "user edit");
    const incorporation = await incorporate(change, store, "apply-once");
    expect(incorporation.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toContain(
      "delegated",
    );
    expect(await readFile(join(sandbox.repo, "concurrent.txt"), "utf8")).toBe(
      "user edit",
    );
    expect(await readFile(join(sandbox.repo, ".git/index"))).toEqual(indexBefore);
    expect((await incorporate(change, store, "apply-once")).status).toBe(
      "applied",
    );
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});
test("overlapping concurrent changes remain untouched and the delegate worktree survives", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    let change = await createChangeSet(
      (await loadWorkspace(sandbox.repo)).folders[0]!,
      join(sandbox.directory, "trees"),
    );
    await writeFile(join(change.worktree, "main.txt"), "delegate\n");
    change = await finishChangeSet(change);
    await writeFile(join(sandbox.repo, "main.txt"), "user\n");
    const incorporation = await incorporate(change, store, "conflict");
    expect(incorporation.status).toBe("conflict");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe("user\n");
    expect(await Bun.file(join(change.worktree, "main.txt")).text()).toBe(
      "delegate\n",
    );
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});
test("binary additions, rename and deletion incorporate without staging user files", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    let change = await createChangeSet(
      (await loadWorkspace(sandbox.repo)).folders[0]!,
      join(sandbox.directory, "trees"),
    );
    await rename(
      join(change.worktree, "main.txt"),
      join(change.worktree, "renamed.txt"),
    );
    await writeFile(
      join(change.worktree, "binary.dat"),
      Buffer.from([0, 1, 255, 0]),
    );
    change = await finishChangeSet(change);
    const incorporation = await incorporate(change, store, "binary");
    expect(incorporation.status).toBe("applied");
    expect(await Bun.file(join(sandbox.repo, "main.txt")).exists()).toBe(false);
    expect(
      new Uint8Array(await Bun.file(join(sandbox.repo, "binary.dat")).arrayBuffer()),
    ).toEqual(new Uint8Array([0, 1, 255, 0]));
    expect(await run(["git", "diff", "--cached", "--name-only"], sandbox.repo)).toBe(
      "",
    );
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("incorporation keeps private permissions and refuses to overwrite ignored user files", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await chmod(join(sandbox.repo, "main.txt"), 0o600);
    await writeFile(join(sandbox.repo, "ignored.txt"), "USER_PRIVATE");
    const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
    let change = await createChangeSet(root, join(sandbox.directory, "trees"));
    await writeFile(
      join(change.worktree, "main.txt"),
      "first\nsecond\ndelegated\n",
    );
    change = await finishChangeSet(change);
    expect((await incorporate(change, store, "keep-mode")).status).toBe(
      "applied",
    );
    expect((await stat(join(sandbox.repo, "main.txt"))).mode & 0o777).toBe(0o600);
    await writeFile(join(change.worktree, "ignored.txt"), "DELEGATE");
    await run(["git", "add", "-f", "ignored.txt"], change.worktree);
    await run(
      [
        "git",
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qm",
        "force",
      ],
      change.worktree,
    );
    change = await finishChangeSet(change);
    const incorporation = await incorporate(change, store, "shadowed");
    expect(incorporation.status).toBe("conflict");
    expect(incorporation.error).toContain("ignored.txt");
    expect(await readFile(join(sandbox.repo, "ignored.txt"), "utf8")).toBe(
      "USER_PRIVATE",
    );
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("a repository's .codebun/worktree-setup runs inside the new worktree; a failing script aborts the change set", async () => {
  const sandbox = await fixture();
  try {
    await mkdir(join(sandbox.repo, ".codebun"));
    const script = join(sandbox.repo, ".codebun/worktree-setup");
    await writeFile(
      script,
      '#!/bin/sh\necho "preparing $CODEBUN_ORIGIN_ROOT"\necho ready > ignored.txt\n',
    );
    await chmod(script, 0o755);
    const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
    const change = await createChangeSet(root, join(sandbox.directory, "trees"));
    expect(change.setupLog).toContain(`preparing`);
    expect(change.setupLog).toContain(basename(sandbox.repo));
    expect(await Bun.file(join(change.worktree, "ignored.txt")).text()).toBe(
      "ready\n",
    );
    expect((await finishChangeSet(change)).patch).toBe("");
    await writeFile(script, "#!/bin/sh\necho broken >&2\nexit 3\n");
    await expect(
      createChangeSet(root, join(sandbox.directory, "trees")),
    ).rejects.toThrow(/broken/);
  } finally {
    await sandbox.cleanup();
  }
});

test("failed setup keeps its original error and prunes even when Git cannot remove the worktree", async () => {
  const sandbox = await fixture();
  const spawn = spyOn(Bun, "spawn");
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await mkdir(join(sandbox.repo, ".codebun"));
    const script = join(sandbox.repo, ".codebun/worktree-setup");
    await writeFile(script, [
      "#!/bin/sh",
      'git -C "$CODEBUN_ORIGIN_ROOT" worktree lock "$CODEBUN_WORKTREE" || exit 1',
      "echo setup failed >&2",
      "exit 3",
    ].join("\n"), { mode: 0o755 });
    const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
    const failure = await createChangeSet(root, join(sandbox.directory, "trees")).catch((error: unknown) => error);
    expect(spawn.mock.calls.some(([command]) =>
      Array.isArray(command) && command.join(" ") === `git -C ${sandbox.repo} worktree prune`,
    )).toBe(true);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      message: t("changes.setupFailed", {
        step: ".codebun/worktree-setup",
        code: 3,
        output: "$ .codebun/worktree-setup\nsetup failed",
      }),
    });
    expect(log.mock.calls).toEqual([
      [expect.stringContaining("remove"), expect.any(Error)],
    ]);
  } finally {
    log.mockRestore();
    spawn.mockRestore();
    await sandbox.cleanup();
  }
});

test("actions.json: worktree-create actions run or abort; finish actions are logged and stay out of the patch", async () => {
  const sandbox = await fixture();
  try {
    await mkdir(join(sandbox.repo, ".codebun"));
    const declare = (actions: object) =>
      writeFile(join(sandbox.repo, ".codebun/actions.json"), JSON.stringify(actions));
    await declare({
      actions: {
        setup: { command: 'echo "ready in $CODEBUN_WORKTREE"' },
        test: { command: "echo generated > artifact.txt; echo boom; exit 4" },
        after: { command: ["echo", "still ran"] },
      },
      runOnWorktreeCreate: ["setup"],
      runOnFinish: ["test", "after"],
    });
    const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
    const trees = join(sandbox.directory, "trees");
    const change = await createChangeSet(root, trees);
    expect(change.setupLog).toStartWith("$ sh -c echo");
    expect(change.setupLog).toContain(`ready in ${change.worktree}`);
    const done = await finishChangeSet(change);
    expect(done.didWorktreeFinishFail).toBe(true);
    expect(done.worktreeFinishLog).toContain("boom\nexit code 4\n$ echo still ran\nstill ran");
    expect(await Bun.file(join(change.worktree, "artifact.txt")).exists()).toBe(true);
    expect(done.patch).toBe("");
    const skipped = await finishChangeSet(change, { runActions: false });
    expect(skipped.worktreeFinishLog).toBeUndefined();
    await writeFile(
      join(change.worktree, ".codebun/actions.json"),
      '{"actions":{"x":{"command":["codebun-no-such-program"]}},"runOnFinish":["x"]}',
    );
    expect((await finishChangeSet(change)).didWorktreeFinishFail).toBe(true);

    await declare({ actions: { setup: { command: "echo broken >&2; exit 3" } }, runOnWorktreeCreate: ["setup"] });
    await expect(createChangeSet(root, trees)).rejects.toThrow(/actions\.json: setup[^]*broken/);
    await writeFile(join(sandbox.repo, ".codebun/actions.json"), "{");
    expect((await createChangeSet(root, trees)).setupLog).toStartWith(".codebun/actions.json: ");
  } finally {
    await sandbox.cleanup();
  }
});

test("three-way incorporation merges disjoint hunks in the same dirty file without touching HEAD or the index", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}\n`);
    await writeFile(join(sandbox.repo, "main.txt"), lines.join(""));
    await run(["git", "add", "main.txt"], sandbox.repo);
    const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
    let change = await createChangeSet(root, join(sandbox.directory, "trees"));
    const delegated = [...lines];
    delegated[9] = "delegate\n";
    await writeFile(join(change.worktree, "main.txt"), delegated.join(""));
    change = await finishChangeSet(change);
    const workspaceLines = [...lines];
    workspaceLines[1] = "user\n";
    await writeFile(join(sandbox.repo, "main.txt"), workspaceLines.join(""));
    const index = await readFile(join(sandbox.repo, ".git/index"));
    const head = await run(["git", "rev-parse", "HEAD"], sandbox.repo);
    const incorporation = await incorporate(change, store, "disjoint");
    expect(incorporation.status).toBe("applied");
    workspaceLines[9] = "delegate\n";
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      workspaceLines.join(""),
    );
    expect(await readFile(join(sandbox.repo, ".git/index"))).toEqual(index);
    expect(await run(["git", "rev-parse", "HEAD"], sandbox.repo)).toBe(head);
    const journal = store.operation("disjoint");
    expect(journal.status).toBe("applied");
    expect(
      Buffer.from(journal.before[0].content, "base64").toString(),
    ).toContain("user");
    expect(journal.applied).toEqual(["main.txt"]);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("true conflicts identify each path and leave even clean merge results unwritten", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    const unusual = "name with\nnewline.txt";
    await writeFile(join(sandbox.repo, unusual), "base\n");
    let change = await createChangeSet(
      (await loadWorkspace(sandbox.repo)).folders[0]!,
      join(sandbox.directory, "trees"),
    );
    for (const path of ["main.txt", unusual]) {
      await writeFile(join(change.worktree, path), "delegate\n");
      await writeFile(join(sandbox.repo, path), "user\n");
    }
    await writeFile(
      join(change.worktree, "clean.txt"),
      "clean delegate addition",
    );
    change = await finishChangeSet(change);
    const index = await readFile(join(sandbox.repo, ".git/index"));
    const incorporation = await incorporate(change, store, "all-conflicts");
    expect(incorporation.status).toBe("conflict");
    expect(incorporation.conflicts).toEqual(["main.txt", unusual]);
    expect(incorporation.error).toContain(unusual);
    expect(await Bun.file(join(sandbox.repo, "clean.txt")).exists()).toBe(false);
    for (const path of ["main.txt", unusual]) {
      expect(await readFile(join(sandbox.repo, path), "utf8")).toBe("user\n");
      expect(await readFile(join(change.worktree, path), "utf8")).toBe(
        "delegate\n",
      );
    }
    expect(await readFile(join(sandbox.repo, ".git/index"))).toEqual(index);
    expect(store.operation("all-conflicts")).toBeUndefined();
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test.each(["binary", "delete/modify", "add/add"])(
  "%s conflicts preserve both sides",
  async (kind) => {
    const sandbox = await fixture();
    const store = new Store(join(sandbox.directory, "state/db"));
    try {
      const path = "conflict.dat";
      if (kind !== "add/add")
        await writeFile(join(sandbox.repo, path), Buffer.from([0, 1, 2]));
      let change = await createChangeSet(
        (await loadWorkspace(sandbox.repo)).folders[0]!,
        join(sandbox.directory, "trees"),
      );
      if (kind === "delete/modify") await unlink(join(change.worktree, path));
      else await writeFile(join(change.worktree, path), Buffer.from([0, 2, 3]));
      change = await finishChangeSet(change);
      await writeFile(join(sandbox.repo, path), Buffer.from([0, 4, 5]));
      const incorporation = await incorporate(change, store, kind);
      expect(incorporation.status).toBe("conflict");
      expect(incorporation.conflicts).toEqual([path]);
      expect(await readFile(join(sandbox.repo, path))).toEqual(
        Buffer.from([0, 4, 5]),
      );
      if (kind === "delete/modify")
        expect(await Bun.file(join(change.worktree, path)).exists()).toBe(
          false,
        );
      else
        expect(await readFile(join(change.worktree, path))).toEqual(
          Buffer.from([0, 2, 3]),
        );
    } finally {
      store.close();
      await sandbox.cleanup();
    }
  },
);

test("checkpoint restore is journalled and undoable, preserving the staged index, HEAD and ignored files", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await writeFile(join(sandbox.repo, "main.txt"), "staged\n");
    await run(["git", "add", "main.txt"], sandbox.repo);
    await writeFile(join(sandbox.repo, "main.txt"), "dirty checkpoint\n");
    await chmod(join(sandbox.repo, "main.txt"), 0o700);
    await writeFile(join(sandbox.repo, "untracked.dat"), Buffer.from([0, 255, 1]));
    await symlink("main.txt", join(sandbox.repo, "link"));
    await writeFile(join(sandbox.repo, "ignored.txt"), "private");
    const index = await readFile(join(sandbox.repo, ".git/index"));
    const head = await run(["git", "rev-parse", "HEAD"], sandbox.repo);
    const checkpoint = await createCheckpoint(sandbox.repo, "conversation");
    expect(checkpoint.ref).toBe("refs/codebun/checkpoints/conversation/1");
    expect(Number.isNaN(Date.parse(checkpoint.createdAt))).toBe(false);
    await writeFile(join(sandbox.repo, "main.txt"), "later\n");
    await chmod(join(sandbox.repo, "main.txt"), 0o600);
    await unlink(join(sandbox.repo, "untracked.dat"));
    await unlink(join(sandbox.repo, "link"));
    await symlink("elsewhere", join(sandbox.repo, "link"));
    await writeFile(join(sandbox.repo, "later.txt"), "later addition");
    const restored = await restoreCheckpoint(
      { repository: sandbox.repo, conversationId: "conversation", ref: checkpoint.ref, store, operationId: "restore" },
    );
    expect(restored.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      "dirty checkpoint\n",
    );
    expect((await stat(join(sandbox.repo, "main.txt"))).mode & 0o111).toBe(0o111);
    expect(await readFile(join(sandbox.repo, "untracked.dat"))).toEqual(
      Buffer.from([0, 255, 1]),
    );
    expect(await readlink(join(sandbox.repo, "link"))).toBe("main.txt");
    expect(await Bun.file(join(sandbox.repo, "later.txt")).exists()).toBe(false);
    expect(store.operation("restore").backup.ref).toBe(restored.backup.ref);
    expect(store.operation("restore").before).toHaveLength(4);
    expect(
      (
        await restoreCheckpoint(
          { repository: sandbox.repo, conversationId: "conversation", ref: checkpoint.ref, store, operationId: "restore" },
        )
      ).backup,
    ).toEqual(restored.backup);
    expect(await listCheckpoints(sandbox.repo, "conversation")).toHaveLength(2);
    expect(
      (
        await restoreCheckpoint(
          { repository: sandbox.repo, conversationId: "conversation", ref: restored.backup.ref, store, operationId: "undo" },
        )
      ).status,
    ).toBe("applied");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe("later\n");
    expect((await stat(join(sandbox.repo, "main.txt"))).mode & 0o111).toBe(0);
    expect(await Bun.file(join(sandbox.repo, "untracked.dat")).exists()).toBe(false);
    expect(await readlink(join(sandbox.repo, "link"))).toBe("elsewhere");
    expect(await readFile(join(sandbox.repo, "later.txt"), "utf8")).toBe(
      "later addition",
    );
    expect(await readFile(join(sandbox.repo, "ignored.txt"), "utf8")).toBe("private");
    expect(await readFile(join(sandbox.repo, ".git/index"))).toEqual(index);
    expect(await run(["git", "rev-parse", "HEAD"], sandbox.repo)).toBe(head);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("checkpoint retention keeps the newest 50 per conversation and validates restore refs", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    const otherConversationCheckpoint = await createCheckpoint(sandbox.repo, "other");
    for (let i = 0; i < 52; i++) await createCheckpoint(sandbox.repo, "conversation");
    const checkpoints = await listCheckpoints(sandbox.repo, "conversation");
    expect(checkpoints).toHaveLength(50);
    expect(checkpoints[0]!.number).toBe(52);
    expect(checkpoints.at(-1)!.number).toBe(3);
    expect(await listCheckpoints(sandbox.repo, "other")).toEqual([otherConversationCheckpoint]);
    for (const ref of [
      "HEAD",
      otherConversationCheckpoint.ref,
      "refs/codebun/checkpoints/conversation/1",
    ])
      await expect(
        restoreCheckpoint({
          repository: sandbox.repo,
          conversationId: "conversation",
          ref,
          store,
          operationId: `invalid:${ref}`,
        }),
      ).rejects.toThrow();
    await expect(createCheckpoint(sandbox.repo, "../escape")).rejects.toThrow();
    expect(await listCheckpoints(sandbox.repo, "conversation")).toHaveLength(50);
    const concurrentCheckpoints = await Promise.all([
      createCheckpoint(sandbox.repo, "conversation"),
      createCheckpoint(sandbox.repo, "conversation"),
    ]);
    expect(concurrentCheckpoints.map((checkpoint) => checkpoint.number)).toEqual([53, 54]);
    expect(await listCheckpoints(sandbox.repo, "conversation")).toHaveLength(50);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("checkpoint restore refuses ignored collisions before writing any files", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await writeFile(join(sandbox.repo, "ignored.txt"), "old tracked file");
    await run(["git", "add", "-f", "ignored.txt"], sandbox.repo);
    await run(["git", "commit", "-qm", "track ignored path"], sandbox.repo);
    const checkpoint = await createCheckpoint(sandbox.repo, "conversation");
    await run(["git", "rm", "--cached", "ignored.txt"], sandbox.repo);
    await run(["git", "commit", "-qm", "untrack ignored path"], sandbox.repo);
    await writeFile(join(sandbox.repo, "ignored.txt"), "private");
    await writeFile(join(sandbox.repo, "main.txt"), "keep current\n");
    const restoration = await restoreCheckpoint(
      { repository: sandbox.repo, conversationId: "conversation", ref: checkpoint.ref, store, operationId: "ignored" },
    );
    expect(restoration.status).toBe("conflict");
    expect(restoration.error).toContain("ignored.txt");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      "keep current\n",
    );
    expect(await readFile(join(sandbox.repo, "ignored.txt"), "utf8")).toBe("private");
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("checkpoints work before a repository's first commit without creating history or an index", async () => {
  const sandbox = await fixture();
  try {
    const emptyRepository = join(sandbox.directory, "empty");
    await mkdir(emptyRepository);
    await run(["git", "init", "-q", emptyRepository]);
    await writeFile(join(emptyRepository, "first.txt"), "new input");
    const checkpoint = await createCheckpoint(emptyRepository, "conversation");
    expect(
      await run(["git", "show", `${checkpoint.ref}:first.txt`], emptyRepository),
    ).toBe("new input");
    expect(await run(["git", "log", "--all", "--format=%s"], emptyRepository)).toBe(
      "CodeBun task snapshot",
    );
    expect(await Bun.file(join(emptyRepository, ".git/index")).exists()).toBe(false);
    await expect(
      run(["git", "rev-parse", "--verify", "HEAD"], emptyRepository),
    ).rejects.toThrow();
  } finally {
    await sandbox.cleanup();
  }
});

test("restoring file/directory/symlink transitions is reversible and never follows a replaced symlink", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    const outside = join(sandbox.directory, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "outside user data");
    await writeFile(join(sandbox.repo, "shape"), "original file");
    const file = await createCheckpoint(sandbox.repo, "conversation");
    await unlink(join(sandbox.repo, "shape"));
    await mkdir(join(sandbox.repo, "shape/nested"), { recursive: true });
    await writeFile(join(sandbox.repo, "shape/nested/inside.txt"), "nested content");
    const directory = await createCheckpoint(sandbox.repo, "conversation");
    const fileRestoration = await restoreCheckpoint(
      { repository: sandbox.repo, conversationId: "conversation", ref: file.ref, store, operationId: "to-file" },
    );
    expect(fileRestoration.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "shape"), "utf8")).toBe("original file");
    expect(
      (
        await restoreCheckpoint(
          { repository: sandbox.repo, conversationId: "conversation", ref: directory.ref, store, operationId: "to-directory" },
        )
      ).status,
    ).toBe("applied");
    expect(
      await readFile(join(sandbox.repo, "shape/nested/inside.txt"), "utf8"),
    ).toBe("nested content");
    await restoreCheckpoint(
      { repository: sandbox.repo, conversationId: "conversation", ref: file.ref, store, operationId: "file-again" },
    );
    await unlink(join(sandbox.repo, "shape"));
    await symlink(outside, join(sandbox.repo, "shape"));
    const link = await createCheckpoint(sandbox.repo, "conversation");
    expect(
      (
        await restoreCheckpoint(
          {
            repository: sandbox.repo,
            conversationId: "conversation",
            ref: directory.ref,
            store,
            operationId: "link-to-directory",
          },
        )
      ).status,
    ).toBe("applied");
    expect(
      await readFile(join(sandbox.repo, "shape/nested/inside.txt"), "utf8"),
    ).toBe("nested content");
    expect(
      (
        await restoreCheckpoint(
          { repository: sandbox.repo, conversationId: "conversation", ref: link.ref, store, operationId: "directory-to-link" },
        )
      ).status,
    ).toBe("applied");
    expect(await readlink(join(sandbox.repo, "shape"))).toBe(outside);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe(
      "outside user data",
    );
    expect(await Bun.file(join(outside, "nested/inside.txt")).exists()).toBe(
      false,
    );
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("restore protects ignored descendants when replacing a directory with a file", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await writeFile(join(sandbox.repo, "shape"), "old file");
    const checkpoint = await createCheckpoint(sandbox.repo, "conversation");
    await unlink(join(sandbox.repo, "shape"));
    await mkdir(join(sandbox.repo, "shape"));
    await writeFile(join(sandbox.repo, "shape/current.txt"), "keep tracked content");
    await writeFile(join(sandbox.repo, "shape/ignored.txt"), "keep private content");
    const restoration = await restoreCheckpoint(
      {
        repository: sandbox.repo,
        conversationId: "conversation",
        ref: checkpoint.ref,
        store,
        operationId: "directory-collision",
      },
    );
    expect(restoration.status).toBe("conflict");
    expect(restoration.error).toContain("shape/ignored.txt");
    expect(await readFile(join(sandbox.repo, "shape/current.txt"), "utf8")).toBe(
      "keep tracked content",
    );
    expect(await readFile(join(sandbox.repo, "shape/ignored.txt"), "utf8")).toBe(
      "keep private content",
    );
    expect(store.operation("directory-collision")).toBeUndefined();
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("incorporation treats wildcard filenames as literal paths", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    let change = await createChangeSet(
      (await loadWorkspace(sandbox.repo)).folders[0]!,
      join(sandbox.directory, "trees"),
    );
    await writeFile(join(change.worktree, "*"), "literal wildcard output");
    await writeFile(join(change.worktree, "unrelated.txt"), "other output");
    change = await finishChangeSet(change);
    expect((await incorporate(change, store, "literal")).status).toBe(
      "applied",
    );
    expect(await readFile(join(sandbox.repo, "*"), "utf8")).toBe(
      "literal wildcard output",
    );
    expect(await readFile(join(sandbox.repo, "unrelated.txt"), "utf8")).toBe(
      "other output",
    );
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      "first\nsecond\nthird\n",
    );
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});
test("restore and incorporation write files through Git's checkout conversions with the target tree's attributes", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const utf16 = (text: string) => Buffer.from(text, "utf16le");
  try {
    await run(["git", "config", "filter.shout.smudge", "tr a-z A-Z"], sandbox.repo);
    await run(["git", "config", "filter.shout.clean", "tr A-Z a-z"], sandbox.repo);
    await writeFile(
      join(sandbox.repo, ".gitattributes"),
      "encoded.txt working-tree-encoding=UTF-16LE\ncrlf.txt text eol=crlf\nshout.txt filter=shout\n",
    );
    await writeFile(join(sandbox.repo, "encoded.txt"), utf16("old text\n"));
    await writeFile(join(sandbox.repo, "crlf.txt"), "a\r\nb\r\n");
    await writeFile(join(sandbox.repo, "shout.txt"), "SHOUT\n");
    await run(["git", "add", "-A", "."], sandbox.repo);
    await run(["git", "commit", "-qm", "attributes"], sandbox.repo);
    const checkpoint = await createCheckpoint(sandbox.repo, "conversation");
    await writeFile(join(sandbox.repo, "encoded.txt"), utf16("new text\n"));
    await writeFile(join(sandbox.repo, "crlf.txt"), "c\r\n");
    await writeFile(join(sandbox.repo, "shout.txt"), "QUIET\n");
    await run(["git", "rm", "-q", ".gitattributes"], sandbox.repo);
    const restored = await restoreCheckpoint(
      { repository: sandbox.repo, conversationId: "conversation", ref: checkpoint.ref, store, operationId: "restore" },
    );
    expect(restored.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "encoded.txt"))).toEqual(
      utf16("old text\n"),
    );
    expect(await readFile(join(sandbox.repo, "crlf.txt"), "utf8")).toBe("a\r\nb\r\n");
    expect(await readFile(join(sandbox.repo, "shout.txt"), "utf8")).toBe("SHOUT\n");
    expect(await Bun.file(join(sandbox.repo, ".gitattributes")).exists()).toBe(true);
    const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
    let change = await createChangeSet(root, join(sandbox.directory, "trees"));
    await writeFile(join(change.worktree, "encoded.txt"), utf16("delegate text\n"));
    change = await finishChangeSet(change);
    expect((await incorporate(change, store, "apply")).status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "encoded.txt"))).toEqual(
      utf16("delegate text\n"),
    );
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});
test("restore leaves submodule pointers alone instead of failing on them", async () => {
  const sandbox = await fixture();
  const submoduleSandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await run(
      ["git", "-c", "protocol.file.allow=always", "submodule", "add", "-q", submoduleSandbox.repo, "sub"],
      sandbox.repo,
    );
    await run(["git", "commit", "-qm", "submodule"], sandbox.repo);
    const checkpoint = await createCheckpoint(sandbox.repo, "conversation");
    await writeFile(join(sandbox.repo, "main.txt"), "later\n");
    await writeFile(join(sandbox.repo, "sub", "main.txt"), "inner change\n");
    await run(["git", "commit", "-qam", "inner"], join(sandbox.repo, "sub"));
    const submoduleHead = await run(["git", "rev-parse", "HEAD"], join(sandbox.repo, "sub"));
    const restored = await restoreCheckpoint(
      { repository: sandbox.repo, conversationId: "conversation", ref: checkpoint.ref, store, operationId: "restore" },
    );
    expect(restored.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      "first\nsecond\nthird\n",
    );
    expect(await run(["git", "rev-parse", "HEAD"], join(sandbox.repo, "sub"))).toBe(submoduleHead);
    expect(await readFile(join(sandbox.repo, "sub", "main.txt"), "utf8")).toBe(
      "inner change\n",
    );
  } finally {
    store.close();
    await submoduleSandbox.cleanup();
    await sandbox.cleanup();
  }
});
test("restore never touches paths a sparse checkout keeps out of the working tree", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await mkdir(join(sandbox.repo, "keep"));
    await mkdir(join(sandbox.repo, "drop"));
    await writeFile(join(sandbox.repo, "keep", "a.txt"), "a\n");
    await writeFile(join(sandbox.repo, "drop", "b.txt"), "b\n");
    await run(["git", "add", "-A", "."], sandbox.repo);
    await run(["git", "commit", "-qm", "dirs"], sandbox.repo);
    await run(["git", "sparse-checkout", "set", "keep"], sandbox.repo);
    expect(await Bun.file(join(sandbox.repo, "drop", "b.txt")).exists()).toBe(false);
    const checkpoint = await createCheckpoint(sandbox.repo, "conversation");
    await run(["git", "sparse-checkout", "add", "drop"], sandbox.repo);
    await writeFile(join(sandbox.repo, "drop", "b.txt"), "b2\n");
    await run(["git", "commit", "-qam", "b2"], sandbox.repo);
    await run(["git", "sparse-checkout", "set", "keep"], sandbox.repo);
    await writeFile(join(sandbox.repo, "keep", "a.txt"), "a2\n");
    const restored = await restoreCheckpoint(
      { repository: sandbox.repo, conversationId: "conversation", ref: checkpoint.ref, store, operationId: "restore" },
    );
    expect(restored.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "keep", "a.txt"), "utf8")).toBe("a\n");
    expect(await Bun.file(join(sandbox.repo, "drop", "b.txt")).exists()).toBe(false);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("snapshots reuse stat data without hiding flagged edits or changing a split user index", async () => {
  const sandbox = await fixture();
  try {
    const { snapshot } = await import("../src/adapters/workspace/changes");
    await run(["git", "update-index", "--assume-unchanged", "main.txt"], sandbox.repo);
    await run(["git", "update-index", "--skip-worktree", ".gitignore"], sandbox.repo);
    await run(["git", "update-index", "--split-index"], sandbox.repo);
    await writeFile(join(sandbox.repo, "main.txt"), "assume changed\n");
    await writeFile(join(sandbox.repo, ".gitignore"), "skip changed\n");
    const index = await readFile(join(sandbox.repo, ".git/index"));
    const commit = await snapshot(sandbox.repo);
    expect(await run(["git", "show", `${commit}:main.txt`], sandbox.repo)).toBe("assume changed");
    expect(await run(["git", "show", `${commit}:.gitignore`], sandbox.repo)).toBe("skip changed");
    expect(await readFile(join(sandbox.repo, ".git/index"))).toEqual(index);
  } finally {
    await sandbox.cleanup();
  }
});
