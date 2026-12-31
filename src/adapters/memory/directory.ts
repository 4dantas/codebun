import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { memoryT } from "../../i18n/memory";

export const indexLimit = 12_000;
const truncationNotice = "\n[Memory index truncated; use recall to search.]\n";

export function ensureSafeDirectory(directory: string, create = false) {
  const absolute = resolve(directory);
  let part = absolute.startsWith(sep) ? sep : "";
  for (const name of absolute.split(sep).filter(Boolean)) {
    part = join(part, name);
    if (!existsSync(part)) {
      if (!create) return false;
      mkdirSync(part, { mode: 0o700 });
    }
    const fileStat = lstatSync(part);
    if (fileStat.isSymbolicLink() || !fileStat.isDirectory())
      throw new Error(memoryT("unsafe"));
  }
  return true;
}

export function readCapped(directory: string, name: string, maxBytes: number) {
  const path = join(directory, name);
  const fileStat = lstatSync(path);
  if (
    !fileStat.isFile() ||
    fileStat.isSymbolicLink() ||
    fileStat.size > maxBytes
  )
    throw new Error(memoryT("unsafe"));
  return readFileSync(path, "utf8");
}

export function writeAtomic(directory: string, name: string, text: string) {
  const target = join(directory, name);
  if (
    existsSync(target) &&
    (lstatSync(target).isSymbolicLink() || !lstatSync(target).isFile())
  )
    throw new Error(memoryT("unsafe"));
  const temporaryPath = join(directory, `.write-${randomUUID()}`);
  try {
    writeFileSync(temporaryPath, text, { flag: "wx", mode: 0o600 });
    renameSync(temporaryPath, target);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

export function readIndexContext(directory: string): string {
  const path = join(directory, "MEMORY.md");
  if (!ensureSafeDirectory(directory) || !existsSync(path)) return "";
  const fileStat = lstatSync(path);
  if (!fileStat.isFile() || fileStat.isSymbolicLink())
    throw new Error(memoryT("unsafe"));
  const descriptor = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(
      indexLimit - Buffer.byteLength(truncationNotice),
    );
    const count = readSync(descriptor, bytes, 0, bytes.length, 0);
    const text = new TextDecoder().decode(bytes.subarray(0, count), {
      stream: true,
    });
    return fileStat.size > bytes.length
      ? text.slice(0, text.lastIndexOf("\n")) + truncationNotice
      : text;
  } finally {
    closeSync(descriptor);
  }
}
