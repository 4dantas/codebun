import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { writePrivateFile } from "./secret-store";

export function registryRoot(): string {
  const custom = process.env.CODEBUN_REGISTRY_DIR?.trim() || process.env.CODEBUN_HOME?.trim();
  if (custom) return custom;
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(xdg, "codebun");
}

export const mcpRegistryFile = () => join(registryRoot(), "mcps.json");
export const skillRegistryFile = () => join(registryRoot(), "skills.json");
export const skillsDir = () => join(registryRoot(), "skills");

export async function readJsonArray<T>(file: string): Promise<T[]> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export async function writeJson(file: string, content: unknown) {
  await writePrivateFile(file, JSON.stringify(content, null, 2) + "\n");
}

const pendingWrites = new Map<string, Promise<void>>();

export async function withRegistryFile<Outcome>(
  file: string,
  operation: () => Promise<Outcome>,
): Promise<Outcome> {
  const pending = (pendingWrites.get(file) ?? Promise.resolve()).then(operation);
  const write = pending.then(() => {}, () => {});
  pendingWrites.set(file, write);
  try {
    return await pending;
  } finally {
    if (pendingWrites.get(file) === write) pendingWrites.delete(file);
  }
}
