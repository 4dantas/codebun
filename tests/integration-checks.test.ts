import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { gitChangeIntegration } from "../src/adapters/workspace/changes";
import { loadWorkspace } from "../src/adapters/workspace/load";
import {
  approveRecipe,
  previewRecipe,
} from "../src/adapters/workspace/project-recipe";
import { fixture, run, until } from "./helpers";

async function integrationFixture(command: string[], prepare: string[][] = []) {
  const sandbox = await fixture();
  const { repo, directory } = sandbox;
  const store = new Store(join(directory, "state/db"));
  const changes = gitChangeIntegration(join(directory, "trees"), store, store);
  const root = (await loadWorkspace(repo)).folders[0]!;
  await mkdir(join(repo, ".codebun"));
  await writeFile(
    join(repo, ".codebun/recipe.json"),
    JSON.stringify({ integration: [...prepare, command] }),
  );
  approveRecipe(store, repo, previewRecipe(store, repo)!.fingerprint);
  const change = await changes.prepare(root);
  await writeFile(join(change.worktree, "feature"), "ready");
  const delivery = await changes.finish(change);
  return {
    repo,
    apply: (remotePrincipal = false, signal?: AbortSignal) =>
      changes.apply(delivery, delivery.resultCommit!, "verify", {
        remotePrincipal,
        signal,
        verifyEligibility() {},
      }),
    async close() {
      store.close();
      await sandbox.cleanup();
    },
  };
}

test("integration checks reject incompatible independent edits before touching the user tree and allow retry", async () => {
  const command = [
    process.execPath,
    "-e",
    'if (await Bun.file("feature").exists() && await Bun.file("other").exists()) throw Error("incompatible")',
  ];
  const sandbox = await integrationFixture(command);
  const { repo } = sandbox;
  try {
    const index = await readFile(join(repo, ".git/index"));
    const worktrees = await run(
      ["git", "worktree", "list", "--porcelain"],
      repo,
    );
    await writeFile(join(repo, "other"), "concurrent edit");
    const rejected = await sandbox.apply();
    expect(rejected.status).toBe("pending");
    expect(rejected.error).toContain("incompatible");
    expect(await Bun.file(join(repo, "feature")).exists()).toBeFalse();
    expect(await readFile(join(repo, ".git/index"))).toEqual(index);
    expect(await run(["git", "worktree", "list", "--porcelain"], repo)).toBe(
      worktrees,
    );
    await Bun.file(join(repo, "other")).delete();
    expect((await sandbox.apply()).status).toBe("applied");
    expect(await readFile(join(repo, "feature"), "utf8")).toBe("ready");
  } finally {
    await sandbox.close();
  }
});

test("a check cannot substitute a modified candidate or run locally for a dedicated principal", async () => {
  const sandbox = await integrationFixture([
    process.execPath,
    "-e",
    'await Bun.write("feature", "altered")',
  ]);
  try {
    const dedicated = await sandbox.apply(true);
    expect(dedicated.status).toBe("pending");
    const local = await sandbox.apply();
    expect(local.status).toBe("pending");
    expect(local.error).not.toBe(dedicated.error);
    expect(await Bun.file(join(sandbox.repo, "feature")).exists()).toBeFalse();
  } finally {
    await sandbox.close();
  }
});

test("the destination is rechecked after the combined tree has been tested", async () => {
  const signal = join((await import("node:os")).tmpdir(), crypto.randomUUID());
  const sandbox = await integrationFixture([
    process.execPath,
    "-e",
    'await Bun.write(process.argv[1], "ready"); while(await Bun.file(process.argv[1]).exists()) await Bun.sleep(10)',
    signal,
  ]);
  try {
    const applying = sandbox.apply();
    const { existsSync } = await import("node:fs");
    await until(() => existsSync(signal));
    await writeFile(join(sandbox.repo, "user-change"), "preserve");
    await Bun.file(signal).delete();
    expect((await applying).status).toBe("conflict");
    expect(await Bun.file(join(sandbox.repo, "feature")).exists()).toBeFalse();
  } finally {
    await sandbox.close();
  }
});

test.skipIf(process.platform === "win32")(
  "worktree dependencies have private writable files",
  async () => {
    const sandbox = await fixture();
    try {
      const worktree = join(sandbox.directory, "copy");
      await mkdir(worktree);
      await mkdir(join(sandbox.repo, "node_modules"));
      const original = join(sandbox.repo, "node_modules/dependency");
      await writeFile(original, "unchanged");
      await run(
        [
          "env",
          "CODEBUN_ORIGIN_ROOT=" + sandbox.repo,
          resolve(".codebun/worktree-setup"),
        ],
        worktree,
      );
      await writeFile(join(worktree, "node_modules/dependency"), "edited");
      expect(await readFile(original, "utf8")).toBe("unchanged");
    } finally {
      await sandbox.cleanup();
    }
  },
);

test("the approved integration sequence prepares ignored dependencies before checking", async () => {
  const sandbox = await integrationFixture(
    [
      process.execPath,
      "-e",
      'if (await Bun.file("ignored.txt").text() !== "available") process.exit(1)',
    ],
    [[process.execPath, "-e", 'await Bun.write("ignored.txt", "available")']],
  );
  try {
    expect((await sandbox.apply()).status).toBe("applied");
    expect(
      await Bun.file(join(sandbox.repo, "ignored.txt")).exists(),
    ).toBeFalse();
  } finally {
    await sandbox.close();
  }
});

test("cancelling an integration releases its worktree and preserves the pending delivery", async () => {
  const sandbox = await integrationFixture([
    process.execPath,
    "-e",
    "await Bun.sleep(60000)",
  ]);
  try {
    const worktrees = await run(
      ["git", "worktree", "list", "--porcelain"],
      sandbox.repo,
    );
    const cancelled = await sandbox.apply(false, AbortSignal.timeout(200));
    expect(cancelled.status).toBe("pending");
    expect(
      await run(["git", "worktree", "list", "--porcelain"], sandbox.repo),
    ).toBe(worktrees);
    expect(await Bun.file(join(sandbox.repo, "feature")).exists()).toBeFalse();
  } finally {
    await sandbox.close();
  }
});
