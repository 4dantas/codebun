import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/adapters/process/process";
import { checkpointFileRounds, createCheckpoint, readCheckpointFile } from "../src/adapters/workspace/changes";

const repository = await mkdtemp(join(tmpdir(), "codebun-rounds-"));
afterAll(() => rm(repository, { recursive: true, force: true }));

test("only the rounds that changed the file are listed, with what it held before", async () => {
  await git(repository, ["init", "-q"]);
  const write = (name: string, text: string) => writeFile(join(repository, name), text);
  await write("a.txt", "one\n");
  await writeFile(join(repository, "latin1.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0xe7]));
  const first = await createCheckpoint(repository, "c");
  await write("a.txt", "two\n");
  await createCheckpoint(repository, "c");
  await write("b.txt", "other\n");
  const third = await createCheckpoint(repository, "c");
  await write("a.txt", "three\n");
  expect((await checkpointFileRounds(repository, "c", "a.txt")).map((checkpoint) => checkpoint.number)).toEqual([3, 1]);
  expect(await readCheckpointFile(repository, "c", first.ref, "a.txt")).toBe("one\n");
  expect(await readCheckpointFile(repository, "c", first.ref, "latin1.txt")).toBe("ç");
  expect(await readCheckpointFile(repository, "c", third.ref, "a.txt")).toBe("two\n");
  expect(await readCheckpointFile(repository, "c", first.ref, "b.txt")).toBeNull();
  expect(await readCheckpointFile(repository, "other", first.ref, "a.txt")).toBeNull();
});
