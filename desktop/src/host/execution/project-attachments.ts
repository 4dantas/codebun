import { lstat, realpath } from "node:fs/promises";
import { basename, relative } from "node:path";
import {
  attachmentsFolder,
  protectedName,
  isProjectFile,
  readRegularFile,
  measureSnapshot,
} from "./project-files";

export async function readAttachment(path: string, limit: number) {
  try {
    if ((await lstat(path)).isSymbolicLink()) return undefined;
    const source = await realpath(path);
    if (source.split(/[\\/]/).some((part) => protectedName.test(part)))
      return undefined;
    const contents = await readRegularFile(source, source, limit);
    return contents && contents.length <= limit ? contents : undefined;
  } catch {
    return undefined;
  }
}

export async function addAttachments(
  files: Record<string, string>,
  paths: string[],
  projectRoot: string,
) {
  const copies = new Map<string, string | undefined>();
  const remaining = measureSnapshot(files);
  for (const [index, path] of paths.entries()) {
    const projectPath = relative(projectRoot, path);
    if (Object.hasOwn(files, projectPath)) {
      copies.set(path, projectPath);
      continue;
    }
    const destination = `${attachmentsFolder}/${index + 1}-${basename(path)}`;
    const contents =
      isProjectFile(destination) && remaining.files > 0
        ? await readAttachment(path, remaining.bytes)
        : undefined;
    if (contents) {
      remaining.bytes -= contents.length;
      remaining.files--;
      files[destination] = contents.toString("base64");
    }
    copies.set(path, contents && destination);
  }
  return copies;
}
