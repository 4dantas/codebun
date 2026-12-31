import { createHash } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../../../../src/adapters/mcp/write-atomic";
import { t } from "../../../../src/i18n/core";
import { CONFIG_FILE, type ExecutorConfig, readExecutorConfig } from "./podman";
import { configurationRoot } from "./preferences";

export const pendingChanges = new Set<string>();

export function configurationRevision(config: ExecutorConfig) {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

export async function readUnchangedConfig(directory: string, revision: string) {
  const metadata = await lstat(join(directory, CONFIG_FILE));
  if (!metadata.isFile()) throw new Error("Expected a regular executor.json");
  const config = await readExecutorConfig(directory);
  if (revision !== configurationRevision(config))
    throw new Error(t("execution.configurationChanged"));
  return config;
}

export async function commitConfiguration(
  directory: string,
  config: ExecutorConfig,
  revision: string | undefined,
  verifyContext: () => void,
) {
  const path = join(directory, CONFIG_FILE);
  const content = JSON.stringify(config, null, 2) + "\n";
  if (revision) {
    if (pendingChanges.has(path))
      throw new Error(t("execution.configurationChanged"));
    pendingChanges.add(path);
    try {
      await readUnchangedConfig(directory, revision);
      verifyContext();
      await writeAtomic(path, content);
    } finally {
      pendingChanges.delete(path);
    }
  } else {
    if (directory === configurationRoot)
      await mkdir(directory, { recursive: true, mode: 0o700 });
    verifyContext();
    await writeFile(path, content, { flag: "wx", mode: 0o600 });
  }
}
