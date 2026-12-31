import { constants } from "node:fs";
import { open, readFile, realpath, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TextFormat } from "../../domain/workspace-files";
import { t } from "../../i18n/core";
import { hasExtendedAttributes } from "./extended-attributes";
import { fileErrorCode } from "./file-errors";
import { decodeFileText, encodeFileText } from "./text-format";

const permissionBits = 0o7777;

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
