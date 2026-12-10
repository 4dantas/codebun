import { expect, test } from "bun:test";
import { join } from "node:path";
import { realpath, writeFile } from "node:fs/promises";
import {
  composeMessage,
  fileAttachment,
  pastedFiles,
  pathTokens,
} from "../src/adapters/workspace/composer-content";
import { fixture } from "./helpers";

test("reference parsing preserves spaces, Unicode and literal shell metacharacters", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "a $(literal) α.txt");
    await writeFile(path, "literal");
    const refs = await pastedFiles(`'${path}'`, sandbox.repo);
    expect(refs[0]).toMatchObject({ kind: "file", path });
    expect(pathTokens("'one file.txt' two\\ file.txt")).toEqual([
      "one file.txt",
      "two file.txt",
    ]);
    expect(composeMessage("Read", refs)).toContain(JSON.stringify(path));
    await expect(fileAttachment("missing.txt", sandbox.repo)).rejects.toThrow();
    const folder = await fileAttachment(sandbox.repo, sandbox.repo);
    expect(folder).toMatchObject({ kind: "file", path: await realpath(sandbox.repo) });
    expect(folder.name.endsWith("/")).toBe(true);
  } finally {
    await sandbox.cleanup();
  }
});
