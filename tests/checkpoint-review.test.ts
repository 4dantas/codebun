import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCheckpoint, listCheckpoints, restoreCheckpoint, reviewCheckpoint } from "../src/adapters/workspace/changes";
import { Store } from "../src/adapters/storage/store";
import { fixture, run } from "./helpers";

test("checkpoint review includes saved and new files without changing HEAD, index or workspace", async () => {
  const sandbox = await fixture();
  try {
    await writeFile(join(sandbox.repo, "main.txt"), "before the request\n");
    const checkpoint = await createCheckpoint(sandbox.repo, "chat-review");
    await writeFile(join(sandbox.repo, "main.txt"), "staged change\n");
    await run(["git", "add", "main.txt"], sandbox.repo);
    await writeFile(join(sandbox.repo, "main.txt"), "saved result\n");
    await writeFile(join(sandbox.repo, "new.md"), "# Generated document\n");
    const indexBefore = await readFile(join(sandbox.repo, ".git/index"));
    const headBefore = await run(["git", "rev-parse", "HEAD"], sandbox.repo);
    await run(["git", "config", "diff.noprefix", "true"], sandbox.repo);
    const { patch } = await reviewCheckpoint(sandbox.repo, "chat-review", checkpoint.ref);
    expect(patch).toContain("-before the request");
    expect(patch).toContain("--- a/main.txt");
    expect(patch).toContain("+++ b/main.txt");
    expect(patch).toContain("+saved result");
    expect(patch).toContain("+# Generated document");
    expect(await readFile(join(sandbox.repo, ".git/index"))).toEqual(indexBefore);
    expect(await run(["git", "rev-parse", "HEAD"], sandbox.repo)).toEqual(headBefore);
    expect(await Bun.file(join(sandbox.repo, "main.txt")).text()).toBe("saved result\n");
    expect(await Bun.file(join(sandbox.repo, "new.md")).text()).toBe("# Generated document\n");
  } finally { await sandbox.cleanup(); }
});

test("checkpoint review rejects arbitrary revisions and another conversation's checkpoint", async () => {
  const sandbox = await fixture();
  try {
    const checkpoint = await createCheckpoint(sandbox.repo, "original-chat");
    for (const ref of [checkpoint.ref, "HEAD", "--output=/tmp/not-allowed"])
      await expect(reviewCheckpoint(sandbox.repo, "different-chat", ref)).rejects.toThrow();
    expect(await reviewCheckpoint(sandbox.repo, "original-chat", checkpoint.ref)).toEqual({ patch: "", latin1Paths: [] });
  } finally { await sandbox.cleanup(); }
});

test("checkpoint review keeps Latin-1 lines readable and names the files that had them", async () => {
  const sandbox = await fixture();
  try {
    const latin1 = join(sandbox.repo, "latin1.txt");
    const utf8 = join(sandbox.repo, "utf8.txt");
    await writeFile(latin1, Buffer.from("caf\xe9\n", "latin1"));
    await writeFile(utf8, "café\n");
    const checkpoint = await createCheckpoint(sandbox.repo, "latin1-chat");
    await writeFile(latin1, "cafe\n");
    await writeFile(utf8, "cafe\n");
    const review = await reviewCheckpoint(sandbox.repo, "latin1-chat", checkpoint.ref);
    expect(review.patch.match(/^-café$/gm)).toHaveLength(2);
    expect(review.latin1Paths).toEqual(["latin1.txt"]);
  } finally { await sandbox.cleanup(); }
});

test("the last restore stays undoable from the checkpoints kept in git", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state.db"));
  try {
    await writeFile(join(sandbox.repo, "main.txt"), "before\n");
    const checkpoint = await createCheckpoint(sandbox.repo, "undo-chat");
    await writeFile(join(sandbox.repo, "main.txt"), "after\n");
    await restoreCheckpoint({
      repository: sandbox.repo,
      conversationId: "undo-chat",
      ref: checkpoint.ref,
      store,
      operationId: "restore-1",
    });
    const undo = (await listCheckpoints(sandbox.repo, "undo-chat")).filter((listed) => listed.undoesRestore);
    expect(undo).toHaveLength(1);
    await restoreCheckpoint({
      repository: sandbox.repo,
      conversationId: "undo-chat",
      ref: undo[0]!.ref,
      store,
      operationId: "restore-2",
    });
    expect(await Bun.file(join(sandbox.repo, "main.txt")).text()).toBe("after\n");
    expect((await listCheckpoints(sandbox.repo, "undo-chat")).some((listed) => listed.undoesRestore)).toBe(false);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("checkpoint review decodes every line of a Latin-1 file with the encoding of the whole change", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "preço.txt");
    await writeFile(path, Buffer.from("caf\xe9\n\xc2\xa3\n", "latin1"));
    const checkpoint = await createCheckpoint(sandbox.repo, "mixed-chat");
    await writeFile(path, "café €\n");
    const review = await reviewCheckpoint(sandbox.repo, "mixed-chat", checkpoint.ref);
    expect(review.patch).toContain("-café\n-\u00c2\u00a3\n+café €\n");
    expect(review.latin1Paths).toEqual(["preço.txt"]);
  } finally { await sandbox.cleanup(); }
});

test("a failed undo marker never leaves an older restore offered for undo", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state.db"));
  const conversation = "stale-chat";
  const path = join(sandbox.repo, "main.txt");
  const marker = join(sandbox.repo, ".git/refs/codebun/checkpoints", conversation, "restored");
  const offeredUndo = async () => (await listCheckpoints(sandbox.repo, conversation)).find((checkpoint) => checkpoint.undoesRestore)?.ref;
  try {
    await writeFile(path, "first\n");
    const first = await createCheckpoint(sandbox.repo, conversation);
    await writeFile(path, "second\n");
    const earlier = await restoreCheckpoint({
      repository: sandbox.repo,
      conversationId: conversation,
      ref: first.ref,
      store,
      operationId: "restore-first",
    });
    expect(await offeredUndo()).toBe(earlier.backup.ref);
    await writeFile(path, "third\n");
    await writeFile(`${marker}.lock`, "");
    await expect(restoreCheckpoint({
      repository: sandbox.repo,
      conversationId: conversation,
      ref: first.ref,
      store,
      operationId: "restore-again",
    })).rejects.toThrow();
    expect(await Bun.file(path).text()).toBe("third\n");
    await rm(`${marker}.lock`);
    const later = await restoreCheckpoint({
      repository: sandbox.repo,
      conversationId: conversation,
      ref: first.ref,
      store,
      operationId: "restore-later",
    });
    expect(await offeredUndo()).toBe(later.backup.ref);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("files already restored are reported as applied when the undo marker cannot be written", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state.db"));
  try {
    await writeFile(join(sandbox.repo, "main.txt"), "before\n");
    const checkpoint = await createCheckpoint(sandbox.repo, "locked-chat");
    await writeFile(join(sandbox.repo, "main.txt"), "after\n");
    await writeFile(join(sandbox.repo, ".git/refs/codebun/checkpoints/locked-chat/restored.lock"), "");
    const restoration = await restoreCheckpoint({
      repository: sandbox.repo,
      conversationId: "locked-chat",
      ref: checkpoint.ref,
      store,
      operationId: "restore-locked",
    });
    expect(restoration.status).toBe("applied");
    expect(restoration.warning).toContain(restoration.backup.ref);
    expect(await Bun.file(join(sandbox.repo, "main.txt")).text()).toBe("before\n");
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});
