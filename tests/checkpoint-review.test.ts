import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCheckpoint, reviewCheckpoint } from "../src/adapters/workspace/changes";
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
    const patch = await reviewCheckpoint(sandbox.repo, "chat-review", checkpoint.ref);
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
    expect(await reviewCheckpoint(sandbox.repo, "original-chat", checkpoint.ref)).toBe("");
  } finally { await sandbox.cleanup(); }
});
