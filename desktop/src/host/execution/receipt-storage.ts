import { homedir } from "node:os";
import { join } from "node:path";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
const receiptName = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
const defaultDirectory = join(homedir(), ".cache", "codebun", "receipts");
const lifetimeMs = 5 * 60_000;
const keepReceipts = 16;

async function receiptPath(directory: string, key: string) {
  if (!receiptName.test(key)) throw new Error("Invalid receipt");
  await mkdir(directory, { mode: 0o700, recursive: true });
  const metadata = await lstat(directory);
  if (
    !metadata.isDirectory() ||
    metadata.mode & 0o077 ||
    metadata.uid !== process.getuid?.()
  )
    throw new Error("Private directory required");
  return join(await realpath(directory), key);
}

export async function saveReceipt(
  key: string,
  reply: unknown,
  directory = defaultDirectory,
) {
  const destination = await receiptPath(directory, key);
  const receipts = await Promise.all(
    (await readdir(directory))
      .filter((name) => receiptName.test(name))
      .map(async (name) => {
        const path = join(directory, name);
        const modified =
          (await lstat(path).catch(() => undefined))?.mtimeMs ?? 0;
        return { path, modified };
      }),
  );
  const expired = receipts
    .sort((left, right) => right.modified - left.modified)
    .filter(
      (receipt, index) =>
        index >= keepReceipts - 1 ||
        Date.now() - receipt.modified >= lifetimeMs,
    );
  await Promise.all(
    expired.map((receipt) => rm(receipt.path, { force: true })),
  );
  const partial = destination + ".partial";
  await writeFile(partial, JSON.stringify(reply), { mode: 0o600, flag: "wx" });
  await rename(partial, destination);
}

export async function readReceipt(key: string, directory = defaultDirectory) {
  const path = await receiptPath(directory, key);
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata?.isFile() || Date.now() - metadata.mtimeMs >= lifetimeMs)
    return null;
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

const operationLifetimeMs = 60 * 60_000;
const operationSuffixes = [".accepted", ".running", ".cancel", ".finished"];

async function hasMarker(path: string) {
  const marker = await lstat(path).catch(() => undefined);
  return marker?.isFile() && Date.now() - marker.mtimeMs < operationLifetimeMs;
}

async function pruneOperations(directory: string) {
  for (const filename of await readdir(directory)) {
    const suffix = operationSuffixes.find((ending) =>
      filename.endsWith(ending),
    );
    if (!suffix || !receiptName.test(filename.slice(0, -suffix.length)))
      continue;
    const path = join(directory, filename);
    const marker = await lstat(path).catch(() => undefined);
    if (marker?.isFile() && Date.now() - marker.mtimeMs >= operationLifetimeMs)
      await rm(path, { force: true });
  }
}

export async function acceptOperation(
  key: string,
  directory = defaultDirectory,
) {
  const path = await receiptPath(directory, key);
  await pruneOperations(directory);
  try {
    await writeFile(path + ".accepted", "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw failure;
  }
}

export async function markOperation(
  key: string,
  state: "running" | "finished" | "cancel",
  directory = defaultDirectory,
) {
  const path = await receiptPath(directory, key);
  await writeFile(path + "." + state, "", { flag: "wx", mode: 0o600 }).catch(
    (failure) => {
      if (failure.code !== "EEXIST") throw failure;
    },
  );
}

export async function operationCancelled(
  key: string,
  directory = defaultDirectory,
) {
  return hasMarker((await receiptPath(directory, key)) + ".cancel");
}

export async function operationResult(
  key: string,
  directory = defaultDirectory,
) {
  const reply = await readReceipt(key, directory);
  if (reply) return reply;
  const path = await receiptPath(directory, key);
  if (await hasMarker(path + ".finished")) return null;
  if (await hasMarker(path + ".running")) return { pending: "running" };
  if (await hasMarker(path + ".accepted")) return { pending: "accepted" };
  return null;
}
