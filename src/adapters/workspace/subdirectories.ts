import { readdir } from "node:fs/promises";

export const DAY_MS = 86_400_000;

export async function listSubdirectories(directory: string) {
  return (await readdir(directory, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}
