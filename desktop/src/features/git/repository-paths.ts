import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

export const escapesFolder = (relativePath: string) =>
  relativePath === ".." ||
  relativePath.startsWith(`..${sep}`) ||
  isAbsolute(relativePath);

export const isInsideFolder = (path: string, folder: string) =>
  !escapesFolder(relative(folder, path));

export async function realpathOfNearestExistingFolder(path: string) {
  let candidate = path;
  for (;;) {
    try {
      return await realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}
