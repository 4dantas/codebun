import { expect, test } from "bun:test";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
      TEST_GIO: gio,
      TEST_TRASH_PATH: path,
    },
  });
  try {
    await writeFile(gio, [
      "#!/bin/sh",
      'test "$1" = trash && test "$2" = -- || exit 2',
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
    expect(failure.stderr).toContain("Permission denied");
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
