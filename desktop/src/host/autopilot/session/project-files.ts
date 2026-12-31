import { mkdir, open, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { git } from "../../../../../src/adapters/process/process";
import { snapshotFiles } from "../../execution/project";
import type { ScreenVm } from "../screen-vm";

const MAX_FILENAME_CHARACTERS = 60;
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const repositoryRequired = "The working directory is outside a Git repository.";
const credentialFile = /(?:^|\/)(?:\.envrc|[^/]+\.env|\.git-credentials|\.pypirc)$/i;

async function listProjectPaths(directory: string, options: string[]) {
  const paths = await git(directory, ["ls-files", "-z", ...options, "--", "."]);
  return paths.toString().split("\0").filter(Boolean);
}

interface ProjectCopy {
  directory: string;
  signal: AbortSignal;
  assertCurrent(): void;
}

export async function copyProjectFiles(vm: ScreenVm, { directory, signal, assertCurrent }: ProjectCopy) {
  const [tracked, ignored] = await Promise.all([
    listProjectPaths(directory, ["--cached"]),
    listProjectPaths(directory, ["--cached", "--others", "--ignored", "--exclude-standard", "--directory"]),
  ]).catch((cause) => { throw new Error(repositoryRequired, { cause }); });
  const ignoredPaths = new Set(ignored);
  const snapshot = await snapshotFiles(directory, signal, { excludes: (path) => ignoredPaths.has(path) || credentialFile.test(path) });
  if (!snapshot) throw new Error(repositoryRequired);
  const omitted = new Set([...snapshot.omitted, ...ignored, ...tracked.filter((path) => !Object.hasOwn(snapshot.files, path))]);
  assertCurrent();
  const imported = await vm.importFiles(snapshot.files);
  return { ...imported, copiedFiles: Object.keys(snapshot.files).length, omitted: [...omitted].sort() };
}

function safeFilename(guestPath: string) {
  const name = basename(guestPath.replaceAll("\\", "/"))
    .replace(/[^\p{L}\p{N}. _-]/gu, "_")
    .replace(/^\.+|[. ]+$/g, "")
    .trim();
  return [...name].slice(0, MAX_FILENAME_CHARACTERS).join("") || "file";
}

export async function saveGuestFile(vm: ScreenVm, path: string, directory: string, signal: AbortSignal) {
  const contents = await vm.exportFile(path);
  signal.throwIfAborted();
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
  const filename = safeFilename(path);
  const extension = extname(filename);
  const stem = basename(filename, extension);
  for (let copy = 0; ; copy++) {
    const savedAs = join(directory, copy ? `${stem}-${copy}${extension}` : filename);
    signal.throwIfAborted();
    const destination = await open(savedAs, "wx", FILE_MODE).catch((failure) => {
      if ((failure as NodeJS.ErrnoException).code !== "EEXIST") throw failure;
    });
    if (!destination) continue;
    try {
      try {
        signal.throwIfAborted();
        await destination.writeFile(contents);
      } finally {
        await destination.close();
      }
      return { savedAs };
    } catch (failure) {
      await rm(savedAs, { force: true });
      throw failure;
    }
  }
}
