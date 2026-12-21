import type { FileEntry, Preview, TextFormat } from "../../domain/workspace-files";
import { t } from "../../i18n/core";
import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasExtendedAttributes } from "./extended-attributes";
import { fileErrorCode } from "./file-errors";
import { decodeFileText, encodeFileText } from "./text-format";

export { trashByHand, trashEntry } from "./trash";

const binarySampleBytes = 8000;
const permissionBits = 0o7777;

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

export function fileChangedOnDisk() {
  return Object.assign(new Error(t("files.changedOnDisk")), { code: "FILE_CHANGED" });
}

async function takeGroup(file: FileHandle, groupId: number) {
  const { uid, gid } = await file.stat();
  return gid === groupId || file.chown(uid, groupId).then(() => true, () => false);
}

async function readBackup(target: string) {
  try {
    return await readFile(target);
  } catch (error) {
    if (["EACCES", "EPERM"].includes(fileErrorCode(error) ?? "")) return;
    throw error;
  }
}

async function stageFileWrite(target: string, bytes: Buffer, { mode, gid }: { mode: number; gid: number }) {
  const temporaryPath = join(dirname(target), `.codebun-save-${crypto.randomUUID()}`);
  let temporary;
  try {
    temporary = await open(temporaryPath, "wx", 0o600);
  } catch (error) {
    if (["EACCES", "EPERM", "EROFS"].includes(fileErrorCode(error) ?? "")) return;
    throw error;
  }
  try {
    let hasSameAccess;
    try {
      hasSameAccess = !hasExtendedAttributes(temporaryPath) && (await takeGroup(temporary, gid));
      if (hasSameAccess) {
        await temporary.writeFile(bytes);
        await temporary.chmod(mode & permissionBits);
        await temporary.sync();
      }
    } finally {
      await temporary.close();
    }
    if (hasSameAccess) return temporaryPath;
    await rm(temporaryPath, { force: true });
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function replaceContents(file: FileHandle, bytes: Buffer) {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await file.write(bytes, written, bytes.length - written, written);
    written += bytesWritten;
  }
  await file.truncate(bytes.length);
}

async function overwriteInPlace(file: FileHandle, bytes: Buffer, previousBytes: Buffer | undefined) {
  try {
    await replaceContents(file, bytes);
  } catch (error) {
    if (previousBytes)
      await replaceContents(file, previousBytes)
        .catch(() => file.truncate(previousBytes.length))
        .catch(() => {});
    throw error;
  }
}

export async function saveFile(path: string, text: string, mtimeMs: number, format?: TextFormat) {
  const target = await realpath(path);
  const original = await open(target, format ? constants.O_WRONLY : constants.O_RDWR);
  try {
    const before = await original.stat();
    if (before.mtimeMs !== mtimeMs) throw fileChangedOnDisk();
    const readBytes = format ? undefined : await original.readFile();
    const bytes = encodeFileText(text, format ?? decodeFileText(readBytes!).format);
    const isReplaceable =
      before.nlink === 1 && before.uid === process.getuid?.() && !hasExtendedAttributes(target);
    const temporaryPath = isReplaceable ? await stageFileWrite(target, bytes, before) : undefined;
    try {
      const previousBytes = temporaryPath
        ? undefined
        : (readBytes ?? (await readBackup(target)));
      const current = await stat(path);
      if (current.dev !== before.dev || current.ino !== before.ino ||
          current.ctimeMs !== before.ctimeMs || current.mtimeMs !== before.mtimeMs)
        throw fileChangedOnDisk();
      if (temporaryPath) {
        const saved = await stat(temporaryPath);
        await rename(temporaryPath, target);
        return saved.mtimeMs;
      }
      await overwriteInPlace(original, bytes, previousBytes);
      return (await original.stat()).mtimeMs;
    } finally {
      if (temporaryPath) await rm(temporaryPath, { force: true });
    }
  } finally {
    await original.close();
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
