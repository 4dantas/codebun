import { lstat, mkdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { t } from "../../i18n/core";
import { run } from "../process/process";
import { fileErrorCode } from "./file-errors";

async function moveToTrash(path: string, trash: string, restorePath: string) {
  const files = join(trash, "files");
  const info = join(trash, "info");
  await mkdir(files, { recursive: true, mode: 0o700 });
  await mkdir(info, { recursive: true, mode: 0o700 });
  for (let suffix = 0; ; suffix++) {
    const name = suffix === 0 ? basename(path) : `${basename(path)}.${suffix + 1}`;
    const infoPath = join(info, `${name}.trashinfo`);
    const trashedPath = join(files, name);
    const deletionDate = new Date().toISOString().slice(0, 19);
    try {
      await writeFile(infoPath, `[Trash Info]\nPath=${encodeURIComponent(restorePath).replaceAll("%2F", "/")}\nDeletionDate=${deletionDate}\n`, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (fileErrorCode(error) === "EEXIST") continue;
      throw error;
    }
    try {
      if (await lstat(trashedPath, { throwIfNoEntry: false })) {
        await rm(infoPath);
        continue;
      }
      await rename(path, trashedPath);
      return;
    } catch (error) {
      await rm(infoPath, { force: true });
      throw error;
    }
  }
}

async function mountRoot(path: string) {
  const device = (await lstat(path)).dev;
  let root = path;
  while (root !== dirname(root) && (await stat(dirname(root))).dev === device) root = dirname(root);
  return root;
}

async function moveToMountTrash(path: string) {
  const root = await mountRoot(path);
  const uid = process.getuid?.();
  if (path === root || uid === undefined) throw new Error(t("files.trashUnavailable"));
  const trash = join(root, `.Trash-${uid}`);
  try {
    await mkdir(trash, { mode: 0o700 }).catch((error) => {
      if (fileErrorCode(error) !== "EEXIST") throw error;
    });
    for (const directory of [trash, join(trash, "files"), join(trash, "info")]) {
      const details = await lstat(directory, { throwIfNoEntry: false });
      if (details && (!details.isDirectory() || details.uid !== uid || (details.mode & 0o077) !== 0))
        throw new Error(t("files.trashUnavailable"));
    }
    await moveToTrash(path, trash, relative(root, path));
  } catch (error) {
    throw new Error(t("files.trashUnavailable"), { cause: error });
  }
}

export async function trashByHand(
  path: string,
  home = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "Trash"),
) {
  const absolute = join(await realpath(dirname(path)), basename(path));
  try {
    await moveToTrash(absolute, home, absolute);
  } catch (error) {
    if (fileErrorCode(error) !== "EXDEV") throw error;
    await moveToMountTrash(absolute);
  }
}

const recycleInWindows = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
if ($drive.DriveType -ne [IO.DriveType]::Fixed) { throw 'Not a local disk' }
$dialogs = [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs
$recycle = [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin
if ([IO.Directory]::Exists($path)) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($path, $dialogs, $recycle)
} else {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path, $dialogs, $recycle)
}
`;

async function moveToWindowsRecycleBin(path: string) {
  const absolute = resolve(path);
  if (!/^[a-z]:\\./i.test(absolute)) throw new Error(t("files.trashUnavailable"));
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { code, stderr } = await run([powershell, "-NoProfile", "-NonInteractive", "-Command", recycleInWindows], {
    input: Buffer.from(absolute).toString("base64") + "\n",
  });
  if (code !== 0) throw new Error(t("files.trashUnavailable"), { cause: stderr.trim() });
}

export async function trashEntry(path: string) {
  if (process.platform === "win32") return moveToWindowsRecycleBin(path);
  if (Bun.which("gio")) {
    const { stderr, code } = await run(["gio", "trash", "--", path], { env: { LC_ALL: "C", LANGUAGE: "C" } });
    if (code === 0) return;
    if (!stderr.includes("not supported")) throw new Error(t("files.trashUnavailable"), { cause: stderr.trim() });
  }
  await trashByHand(path);
}
