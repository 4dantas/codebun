import { writeFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isProcessAlive } from "../process/process-liveness";
import { withDiskErrorCode } from "./errors";

async function isHeldBySession(bundle: string) {
  const bundleStat = await withDiskErrorCode(lstat(bundle));
  if (!bundleStat.isDirectory() || bundleStat.isSymbolicLink()) return false;
  const markers = await withDiskErrorCode(readdir(bundle));
  return markers.some((marker) => {
    const pid = Number(/^\.codebun-session-(\d+)$/.exec(marker)?.[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
    return isProcessAlive(pid);
  });
}

export async function removeUnheldBundles(versionsDirectory: string) {
  const removeAll = () =>
    withDiskErrorCode(rm(versionsDirectory, { force: true, recursive: true }));
  const directory = await lstat(versionsDirectory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!directory?.isDirectory() || directory.isSymbolicLink())
    return removeAll();
  for (const name of await withDiskErrorCode(readdir(versionsDirectory))) {
    const bundle = join(versionsDirectory, name);
    if (!(await isHeldBySession(bundle)))
      await withDiskErrorCode(rm(bundle, { force: true, recursive: true }));
  }
  if (!(await withDiskErrorCode(readdir(versionsDirectory))).length)
    await removeAll();
}

export function retainBundle(versionsDirectory: string, executable: string) {
  const bundle = dirname(dirname(executable));
  if (dirname(bundle) !== versionsDirectory) return;
  try {
    writeFileSync(join(bundle, `.codebun-session-${process.pid}`), "", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}
