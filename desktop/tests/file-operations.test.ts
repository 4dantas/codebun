import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  stat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  symlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyEntry } from "../src/host/workspace/file-operations";
import { coreLocale, setCoreLocale } from "../../src/i18n/core";

let directory: string;
let root: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codebun-copy-"));
  root = join(directory, "workspace");
  await mkdir(root);
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("exclusive workspace copies", () => {
  test("copy collisions report the active locale at the time of the error", async () => {
    const previous = coreLocale();
    const from = join(root, "from");
    const to = join(root, "to");
    await writeFile(from, "source");
    await writeFile(to, "target");
    try {
      setCoreLocale("pt");
      await expect(copyEntry(from, to, [root])).rejects.toThrow("O destino já existe.");
      setCoreLocale("en");
      await expect(copyEntry(from, to, [root])).rejects.toThrow("The destination already exists.");
    } finally {
      setCoreLocale(previous);
    }
  });
  test("copies nested directories and binary bytes with independent contents", async () => {
    await mkdir(join(root, "from/sub"), { recursive: true });
    const bytes = new Uint8Array(150_000).map((_, index) => index % 256);
    await writeFile(join(root, "from/sub/data.bin"), bytes);
    await copyEntry(join(root, "from"), join(root, "copy"), [root]);
    expect(
      new Uint8Array(await readFile(join(root, "copy/sub/data.bin"))),
    ).toEqual(bytes);
    await writeFile(join(root, "copy/sub/data.bin"), "changed");
    expect((await readFile(join(root, "from/sub/data.bin"))).length).toBe(
      150_000,
    );
  });
  test("never overwrites an existing file or directory", async () => {
    await writeFile(join(root, "a"), "original");
    await writeFile(join(root, "b"), "keep");
    await expect(
      copyEntry(join(root, "a"), join(root, "b"), [root]),
    ).rejects.toThrow();
    expect(await readFile(join(root, "b"), "utf8")).toBe("keep");
    await mkdir(join(root, "folder"));
    await expect(
      copyEntry(join(root, "a"), join(root, "folder"), [root]),
    ).rejects.toThrow();
    expect(await readdir(join(root, "folder"))).toEqual([]);
  });
  test("rejects recursive, same-path and root copies before creating anything", async () => {
    await mkdir(join(root, "folder"));
    for (const target of ["folder", "folder/child"])
      await expect(
        copyEntry(join(root, "folder"), join(root, target), [root]),
      ).rejects.toThrow();
    await expect(copyEntry(root, join(root, "copy"), [root])).rejects.toThrow();
    expect((await readdir(root)).sort()).toEqual(["folder"]);
  });
  test("canonical destination validation refuses a link to a directory outside workspace", async () => {
    const outside = join(directory, "outside");
    await mkdir(outside);
    await writeFile(join(root, "a"), "original");
    await symlink(outside, join(root, "escape"));
    await expect(
      copyEntry(join(root, "a"), join(root, "escape/a"), [root]),
    ).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });
  test("source symlinks and nested links are refused and the partial copy is cleaned up", async () => {
    await mkdir(join(root, "source"));
    await writeFile(join(root, "source/a"), "original");
    await symlink(join(root, "source/a"), join(root, "source/b"));
    await expect(
      copyEntry(join(root, "source/b"), join(root, "linkcopy"), [root]),
    ).rejects.toThrow();
    await expect(
      copyEntry(join(root, "source"), join(root, "copy"), [root]),
    ).rejects.toThrow();
    expect((await readdir(root)).sort()).toEqual(["source"]);
    expect(await readFile(join(root, "source/a"), "utf8")).toBe("original");
  });
  test("dangling symlinks at destination count as collisions and stay intact", async () => {
    await writeFile(join(root, "a"), "original");
    await symlink(join(root, "missing"), join(root, "b"));
    await expect(
      copyEntry(join(root, "a"), join(root, "b"), [root]),
    ).rejects.toThrow();
    expect((await readdir(root)).sort()).toEqual(["a", "b"]);
  });
  test("concurrent copies to the same target have one winner and never erase it", async () => {
    await writeFile(join(root, "a"), "A".repeat(200_000));
    await writeFile(join(root, "b"), "B".repeat(200_000));
    const outcomes = await Promise.allSettled([
      copyEntry(join(root, "a"), join(root, "target"), [root]),
      copyEntry(join(root, "b"), join(root, "target"), [root]),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(["A".repeat(200_000), "B".repeat(200_000)]).toContain(
      await readFile(join(root, "target"), "utf8"),
    );
  });
});


test("copies read-only folders before restoring their permissions", async () => {
  const source = join(root, "read-only");
  const target = join(root, "copy");
  await mkdir(source);
  await writeFile(join(source, "file"), "kept");
  await chmod(source, 0o555);
  try {
    await copyEntry(source, target, [root]);
    expect(await readFile(join(target, "file"), "utf8")).toBe("kept");
    expect((await stat(target)).mode & 0o777).toBe((await stat(source)).mode & 0o777);
  } finally {
    await chmod(source, 0o755);
    await chmod(target, 0o755).catch(() => {});
  }
});
