import type { FileEntry, Preview } from "../../domain/workspace-files";
import { t } from "../../i18n/core";
import { run } from "../process/process";
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";


export async function listDirectory(path: string): Promise<FileEntry[]> {
  const directoryEntries = await readdir(path, { withFileTypes: true });
  const entries = await Promise.all(
    directoryEntries
      .filter((directoryEntry) => directoryEntry.name !== ".git")
      .map(async (directoryEntry) => ({
        name: directoryEntry.name,
        path: join(path, directoryEntry.name),
        directory:
          directoryEntry.isDirectory() ||
          (directoryEntry.isSymbolicLink() &&
            (await stat(join(path, directoryEntry.name)).then(
              (targetStat) => targetStat.isDirectory(),
              () => false,
            ))),
      })),
  );
  return entries.sort(
    (a, b) =>
      Number(b.directory) - Number(a.directory) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
}


export async function readPreview(
  path: string,
  limit = 256 * 1024,
): Promise<Preview> {
  const { size, mtimeMs } = await stat(path);
  if (limit === 0) return { size, mtimeMs, binary: false, truncated: size > 0, text: "" };
  const openedFile = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(size, limit));
    await openedFile.read(buffer, 0, buffer.length, 0);
    const isBinary = buffer.subarray(0, 8000).includes(0);
    return {
      size,
      mtimeMs,
      binary: isBinary,
      truncated: size > limit,
      text: isBinary ? "" : buffer.toString("utf8"),
    };
  } finally {
    await openedFile.close();
  }
}

export async function saveFile(path: string, text: string, mtimeMs: number) {
  if ((await stat(path)).mtimeMs !== mtimeMs)
    throw new Error(t("files.changedOnDisk"));
  await writeFile(path, text);
  return (await stat(path)).mtimeMs;
}

export async function readData(path: string, limit = 20 * 1024 * 1024) {
  if ((await stat(path)).size > limit) throw new Error(t("files.tooLarge"));
  return (await readFile(path)).toString("base64");
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

export async function createEntry(path: string, directory: boolean) {
  if (await exists(path)) throw new Error(t("files.exists"));
  if (directory) await mkdir(path);
  else await writeFile(path, "", { flag: "wx" });
}

export async function moveEntry(from: string, to: string) {
  if (await exists(to)) throw new Error(t("files.exists"));
  await mkdir(dirname(to), { recursive: true });
  await rename(from, to);
}

export async function trashByHand(
  path: string,
  home = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "Trash"),
) {
  await mkdir(join(home, "files"), { recursive: true });
  await mkdir(join(home, "info"), { recursive: true });
  let name = basename(path);
  for (let n = 2; await exists(join(home, "files", name)); n++) name = `${basename(path)}.${n}`;
  await writeFile(
    join(home, "info", `${name}.trashinfo`),
    `[Trash Info]\nPath=${encodeURI(path)}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`,
  );
  await rename(path, join(home, "files", name));
}

export async function trashEntry(path: string) {
  if (Bun.which("gio")) {
    const { stderr, code } = await run(["gio", "trash", "--", path]);
    if (code === 0) return;
    if (!stderr.includes("not supported")) throw new Error(stderr.trim() || `gio trash: ${code}`);
  }
  await trashByHand(path);
}

export interface TreeRow {
  entry: FileEntry;
  depth: number;
}

export function flattenTree(
  top: readonly FileEntry[],
  children: ReadonlyMap<string, readonly FileEntry[]>,
  expanded: ReadonlySet<string>,
  visible: (entry: FileEntry) => boolean = () => true,
) {
  const rows: TreeRow[] = [];
  const walk = (entries: readonly FileEntry[], depth: number) => {
    for (const entry of entries) {
      if (!visible(entry)) continue;
      rows.push({ entry, depth });
      if (entry.directory && expanded.has(entry.path))
        walk(children.get(entry.path) ?? [], depth + 1);
    }
  };
  walk(top, 0);
  return rows;
}
