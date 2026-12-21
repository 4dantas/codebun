import { expect, test } from "bun:test";
import { chmod, chown, link as hardLink, lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { run } from "../src/adapters/process/process";
import { flattenTree, listDirectory, readPreview, saveFile } from "../src/adapters/workspace/files";
import type { FileEntry } from "../src/domain/workspace-files";
import { fixture } from "./helpers";

test.skipIf(process.platform === "win32")("trash keeps gio failures and falls back only when unsupported", async () => {
  const sandbox = await fixture();
  const gio = join(sandbox.repo, "gio");
  const workspaceFiles = new URL("../src/adapters/workspace/files.ts", import.meta.url).pathname;
  const trash = (path: string) => run([process.execPath, "--eval", `
    import { trashEntry } from ${JSON.stringify(workspaceFiles)};
    if (Bun.which("gio") !== process.env.TEST_GIO) throw new Error("Missing gio fixture");
    await trashEntry(process.env.TEST_TRASH_PATH);
  `], {
    env: {
      PATH: `${sandbox.repo}:${process.env.PATH ?? ""}`,
      XDG_DATA_HOME: sandbox.repo,
      LANG: "pt_BR.UTF-8",
      LANGUAGE: "pt_BR",
      TEST_GIO: gio,
      TEST_TRASH_PATH: path,
    },
  });
  try {
    await writeFile(gio, [
      "#!/bin/sh",
      'test "$1" = trash && test "$2" = -- || exit 2',
      'test "$LC_ALL" = C && test "$LANGUAGE" = C || exit 3',
      'case "$3" in',
      '  */unsupported) echo "Trash not supported" >&2; exit 1 ;;',
      '  */refused) echo "Permission denied" >&2; exit 1 ;;',
      '  *) mv -- "$3" "$3.trashed" ;;',
      "esac",
    ].join("\n"), { mode: 0o755 });
    const ok = join(sandbox.repo, "supported");
    const refused = join(sandbox.repo, "refused");
    const unsupported = join(sandbox.repo, "unsupported");
    await Promise.all([ok, refused, unsupported].map((path) => writeFile(path, "kept")));
    expect(await trash(ok)).toMatchObject({ code: 0, stderr: "" });
    expect(await readFile(`${ok}.trashed`, "utf8")).toBe("kept");
    const failure = await trash(refused);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("mover o item para a lixeira");
    expect(await readFile(refused, "utf8")).toBe("kept");
    expect(await trash(unsupported)).toMatchObject({ code: 0, stderr: "" });
    expect(await readFile(join(sandbox.repo, "Trash/files/unsupported"), "utf8")).toBe("kept");
  } finally {
    await sandbox.cleanup();
  }
});

test("the tree lists folders first, hides .git, and flattens only expanded folders", async () => {
  const sandbox = await fixture();
  try {
    await mkdir(join(sandbox.repo, "src/ui"), { recursive: true });
    await writeFile(join(sandbox.repo, "src/ui/App.tsx"), "x");
    await writeFile(join(sandbox.repo, "Zeta.md"), "z");
    await writeFile(join(sandbox.repo, "alpha.md"), "a");
    const top = await listDirectory(sandbox.repo);
    expect(top.map((entry) => entry.name)).toEqual([
      "src",
      ".gitignore",
      "alpha.md",
      "main.txt",
      "Zeta.md",
    ]);
    const src = join(sandbox.repo, "src");
    const children = new Map<string, FileEntry[]>([
      [src, await listDirectory(src)],
      [join(src, "ui"), await listDirectory(join(src, "ui"))],
    ]);
    const names = (
      expanded: string[],
      visible?: (entry: FileEntry) => boolean,
    ) =>
      flattenTree(top, children, new Set(expanded), visible).map(
        (row) => `${row.depth}:${row.entry.name}`,
      );
    expect(names([])).toEqual([
      "0:src",
      "0:.gitignore",
      "0:alpha.md",
      "0:main.txt",
      "0:Zeta.md",
    ]);
    expect(names([src, join(src, "ui")]).slice(0, 3)).toEqual([
      "0:src",
      "1:ui",
      "2:App.tsx",
    ]);
    expect(
      names([src, join(src, "ui")], (entry) => entry.name !== "src"),
    ).not.toContain("1:ui");
  } finally {
    await sandbox.cleanup();
  }
});

test("previews read the beginning of big files and do not print binaries", async () => {
  const sandbox = await fixture();
  try {
    const big = join(sandbox.repo, "big.txt");
    await writeFile(big, "linha\n".repeat(100));
    const preview = await readPreview(big, 60);
    expect(preview).toMatchObject({
      size: 600,
      truncated: true,
      binary: false,
    });
    expect(preview.text).toBe("linha\n".repeat(10));
    const image = join(sandbox.repo, "image.png");
    await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    expect(await readPreview(image)).toMatchObject({ binary: true, text: "" });
  } finally {
    await sandbox.cleanup();
  }
});

test("saving refuses a file that changed on disk after it was read", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "a.ts");
    await writeFile(path, "one\n");
    const { mtimeMs } = await readPreview(path);
    await writeFile(path, "agent\n");
    await utimes(path, new Date(), new Date(Date.now() + 5000));
    await expect(saveFile(path, "mine\n", mtimeMs)).rejects.toThrow(
      "mudou no disco",
    );
    expect(await readFile(path, "utf8")).toBe("agent\n");
    const fresh = (await readPreview(path)).mtimeMs;
    await saveFile(path, "mine\n", fresh);
    expect(await readFile(path, "utf8")).toBe("mine\n");
  } finally {
    await sandbox.cleanup();
  }
});

test("Latin-1 bytes round-trip and text outside Latin-1 leaves the original intact", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "latin1.txt");
    const original = Buffer.from([0xe7, 0xe3, 0x80, 0x9f]);
    await writeFile(path, original);
    const preview = await readPreview(path);
    expect(preview).toMatchObject({ text: "çã\u0080\u009f", format: { encoding: "latin1", bom: false } });
    await expect(saveFile(path, "☺", preview.mtimeMs, preview.format)).rejects.toThrow("Latin-1");
    expect(await readFile(path)).toEqual(original);
    await saveFile(path, "X" + preview.text, preview.mtimeMs, preview.format);
    expect(await readFile(path)).toEqual(Buffer.concat([Buffer.from("X"), original]));
  } finally {
    await sandbox.cleanup();
  }
});

test("a BOM remains at byte zero even after editing the first character", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "bom.txt");
    await writeFile(path, "\ufeffação");
    const preview = await readPreview(path);
    expect(preview).toMatchObject({ text: "ação", format: { encoding: "utf8", bom: true } });
    expect(await readPreview(path, 5)).toMatchObject({ text: "a", truncated: true, format: { encoding: "utf8", bom: true } });
    await saveFile(path, "Q" + preview.text, preview.mtimeMs, preview.format);
    expect(await readFile(path)).toEqual(Buffer.from("\ufeffQação"));
  } finally {
    await sandbox.cleanup();
  }
});

test.skipIf(process.platform !== "linux" || !Bun.which("prlimit"))("a failed atomic save preserves the executable target and its link", async () => {
  const sandbox = await fixture();
  try {
    const target = join(sandbox.repo, "original");
    const link = join(sandbox.repo, "link");
    await writeFile(target, "old", { mode: 0o751 });
    await symlink(target, link);
    const before = await stat(target);
    const filenames = await readdir(sandbox.repo);
    const adapter = new URL("../src/adapters/workspace/files.ts", import.meta.url).pathname;
    const failed = await run(["prlimit", "--fsize=8192", process.execPath, "--eval", `
      import { saveFile } from ${JSON.stringify(adapter)};
      await saveFile(process.argv[1], "X".repeat(20_000), Number(process.argv[2]));
    `, link, String(before.mtimeMs)]);
    expect(failed.code).not.toBe(0);
    expect(failed.stderr).toContain("EFBIG");
    expect(await readFile(target, "utf8")).toBe("old");
    expect(await readdir(sandbox.repo)).toEqual(filenames);
    await saveFile(link, "new", before.mtimeMs);
    expect(await readFile(target, "utf8")).toBe("new");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect((await stat(target)).mode & 0o777).toBe(before.mode & 0o777);
  } finally {
    await sandbox.cleanup();
  }
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("a writable file in a read-only folder remains editable", async () => {
  const sandbox = await fixture();
  const directory = join(sandbox.repo, "read-only");
  const path = join(directory, "text");
  try {
    await mkdir(directory);
    await writeFile(path, "old text");
    const { mtimeMs, format } = await readPreview(path);
    await chmod(path, 0o200);
    const original = await stat(path);
    await chmod(directory, 0o555);
    await saveFile(path, "new", mtimeMs, format);
    const saved = await stat(path);
    expect(saved.ino).toBe(original.ino);
    expect(saved.mode & 0o777).toBe(0o200);
    await chmod(path, 0o600);
    expect(await readFile(path, "utf8")).toBe("new");
  } finally {
    await chmod(directory, 0o755);
    await sandbox.cleanup();
  }
});

test.skipIf(process.platform !== "linux")("trash moves a folder on another device without leaving home trash metadata", async () => {
  const sandbox = await fixture();
  const directory = await mkdtemp("/dev/shm/codebun-trash-test-");
  const folder = join(directory, basename(directory));
  const mountTrash = `/dev/shm/.Trash-${process.getuid!()}`;
  const homeTrash = join(sandbox.repo, "Trash");
  const mountTrashExisted = await lstat(mountTrash, { throwIfNoEntry: false });
  try {
    await mkdir(folder);
    await writeFile(join(folder, "kept"), "content");
    const { trashByHand } = await import("../src/adapters/workspace/files");
    await trashByHand(folder, homeTrash);
    const name = basename(folder);
    expect(await readdir(join(homeTrash, "info"))).toEqual([]);
    expect(await readFile(join(mountTrash, "files", name, "kept"), "utf8")).toBe("content");
    expect(await readFile(join(mountTrash, "info", name + ".trashinfo"), "utf8")).toContain(`Path=${name}/${name}\n`);
  } finally {
    await rm(join(mountTrash, "files", basename(folder)), { recursive: true, force: true });
    await rm(join(mountTrash, "info", basename(folder) + ".trashinfo"), { force: true });
    if (!mountTrashExisted) {
      await rmdir(join(mountTrash, "files")).catch(() => {});
      await rmdir(join(mountTrash, "info")).catch(() => {});
      await rmdir(mountTrash).catch(() => {});
    }
    await rm(directory, { recursive: true, force: true });
    await sandbox.cleanup();
  }
});

test.skipIf(process.platform === "win32")("saving a hard-linked file keeps both names on the same contents", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "first-name");
    const otherName = join(sandbox.repo, "second-name");
    await writeFile(path, "a longer old text");
    await hardLink(path, otherName);
    const { mtimeMs, format } = await readPreview(path);
    await saveFile(path, "new", mtimeMs, format);
    expect(await readFile(otherName, "utf8")).toBe("new");
    expect((await stat(path)).nlink).toBe(2);
  } finally {
    await sandbox.cleanup();
  }
});

const secondaryGroup = process.getgroups?.().find((group) => group !== process.getgid!());

test.skipIf(process.platform !== "linux" || secondaryGroup === undefined)("saving keeps the group of a file shared with a secondary group", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "shared");
    await writeFile(path, "old");
    await chown(path, process.getuid!(), secondaryGroup!);
    await chmod(path, 0o660);
    const { mtimeMs, format } = await readPreview(path);
    await saveFile(path, "new", mtimeMs, format);
    const saved = await stat(path);
    expect(saved.gid).toBe(secondaryGroup!);
    expect(saved.mode & 0o777).toBe(0o660);
    expect(await readFile(path, "utf8")).toBe("new");
  } finally {
    await sandbox.cleanup();
  }
});

test.skipIf(process.platform !== "linux" || !Bun.which("setfattr") || !Bun.which("getfattr"))("saving keeps the extended attributes of the file", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "tagged");
    await writeFile(path, "old");
    expect((await run(["setfattr", "-n", "user.codebun", "-v", "kept", path])).code).toBe(0);
    const { mtimeMs, format } = await readPreview(path);
    await saveFile(path, "new", mtimeMs, format);
    expect((await run(["getfattr", "--only-values", "-n", "user.codebun", path])).stdout.toString()).toBe("kept");
    expect(await readFile(path, "utf8")).toBe("new");
  } finally {
    await sandbox.cleanup();
  }
});

test.skipIf(process.platform !== "linux" || !Bun.which("setfacl") || !Bun.which("getfacl"))("saving never gives a file the default access list of its folder", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "private");
    await writeFile(path, "old");
    await chmod(path, 0o660);
    expect((await run(["setfacl", "-d", "-m", "u:65534:rwx", sandbox.repo])).code).toBe(0);
    const { mtimeMs, format } = await readPreview(path);
    await saveFile(path, "new", mtimeMs, format);
    expect((await run(["getfacl", "-c", path])).stdout.toString()).not.toContain("65534");
    expect(await readFile(path, "utf8")).toBe("new");
    expect((await readdir(sandbox.repo)).filter((name) => name.startsWith(".codebun-save-"))).toEqual([]);
  } finally {
    await sandbox.cleanup();
  }
});

test.skipIf(process.platform !== "linux" || !Bun.which("prlimit"))("a save that fails while writing in place puts the original bytes back", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.repo, "first-name");
    await writeFile(path, "the original text");
    await hardLink(path, join(sandbox.repo, "second-name"));
    const { mtimeMs } = await stat(path);
    const adapter = new URL("../src/adapters/workspace/files.ts", import.meta.url).pathname;
    for (const format of [undefined, { encoding: "utf8", bom: false }]) {
      const current = format ? (await stat(path)).mtimeMs : mtimeMs;
      const failed = await run(["prlimit", "--fsize=8192", process.execPath, "--eval", `
        import { saveFile } from ${JSON.stringify(adapter)};
        await saveFile(process.argv[1], "X".repeat(20_000), Number(process.argv[2]), ${JSON.stringify(format)});
      `, path, String(current)]);
      expect(failed.code).not.toBe(0);
      expect(failed.stderr).toContain("EFBIG");
      expect(await readFile(path, "utf8")).toBe("the original text");
    }
  } finally {
    await sandbox.cleanup();
  }
});
