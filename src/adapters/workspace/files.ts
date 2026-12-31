import type { FileEntry, Preview } from "../../domain/workspace-files";
import { t } from "../../i18n/core";
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeFileText } from "./text-format";

export { fileChangedOnDisk, saveFile } from "./file-save";
export { trashByHand, trashEntry } from "./trash";

const binarySampleBytes = 8000;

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
  if (limit === 0) {
    const { size, mtimeMs } = await stat(path);
    return { size, mtimeMs, binary: false, truncated: size > 0, text: "", format: { encoding: "utf8", bom: false } };
  }
  const openedFile = await open(path, "r");
  try {
    const details = await openedFile.stat();
    const { size, mtimeMs } = details;
    if (details.isDirectory()) throw Object.assign(new Error("Cannot read a directory as text"), { code: "EISDIR" });
    const buffer = Buffer.alloc(Math.min(size, limit));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await openedFile.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const bytes = buffer.subarray(0, length);
    const binary = bytes.subarray(0, binarySampleBytes).includes(0);
    const truncated = size > limit;
    const { text, format } = decodeFileText(binary ? Buffer.alloc(0) : bytes, truncated);
    return { size, mtimeMs, binary, truncated, text, format };
  } finally {
    await openedFile.close();
  }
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
