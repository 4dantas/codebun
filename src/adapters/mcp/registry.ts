import { bindPrivateCredentials, deletePrivateCredentials } from "./private-accounts";
import type { ManagedMcp } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import { setProjectVisibility } from "./project-visibility";
import { removeUnusedMcpSecrets, storeMcpOAuthSecret, storeMcpSecrets } from "./registry-secrets";
import { mcpRegistryFile, withRegistryFile, writeJson } from "./registry-files";
import { removeOAuthSignIn } from "./oauth/credentials";
import { createManagedMcp, type McpInput } from "./registry-input";
import { readManagedMcpRegistry } from "./registry-store";

export { CURATED_MCPS } from "./curated-mcps";
export { registryRoot } from "./registry-files";
export * from "./skills";
export { validateMcpName } from "./registry-input";
export { isManagedMcpActive, listManagedMcps } from "./registry-store";
export { activeManagedMcps } from "./registry-session";

interface UpsertOptions {
  createOnly?: boolean;
  privateCredentials?: Record<string, string>;
  privateDirectory?: string;
}

async function protectCredentials(input: McpInput, previous?: ManagedMcp, options?: UpsertOptions) {
  const configuration = createManagedMcp(input, previous);
  if (options?.privateCredentials && configuration.oauth) throw new Error(t("mcp.privateUnavailable"));
  if (options?.privateDirectory) configuration.privateDirectory = options.privateDirectory;
  return options?.privateCredentials
    ? await bindPrivateCredentials(configuration, options.privateCredentials)
    : await storeMcpSecrets(configuration, previous);
}

export function upsertManagedMcp(input: McpInput, options?: UpsertOptions): Promise<ManagedMcp> {
  return withRegistryFile(mcpRegistryFile(), async () => {
    const mcps = await readManagedMcpRegistry();
    const previous = mcps.find((server) => server.name === input.name.trim());
    if (previous && options?.createOnly) throw new Error(t("mcp.alreadyAdded", { name: previous.name }));
    const stored = await protectCredentials(input, previous, options);
    if (previous?.oauth && previous.url !== stored.url) await removeOAuthSignIn(previous);
    const server = await storeMcpOAuthSecret(stored, input.oauth?.clientSecret);
    try {
      await writeJson(mcpRegistryFile(), [...mcps.filter(({ name }) => name !== server.name), server]);
    } catch (error) {
      if (options?.privateCredentials) await deletePrivateCredentials(stored).catch(() => {});
      throw error;
    }
    if (previous) await removeUnusedMcpSecrets(previous, server);
    return server;
  });
}

export function toggleManagedMcp(
  name: string,
  enabled: boolean,
  projectPath?: string,
): Promise<ManagedMcp> {
  return withRegistryFile(mcpRegistryFile(), async () => {
    const mcps = await readManagedMcpRegistry();
    const index = mcps.findIndex((server) => server.name === name);
    const server = mcps[index];
    if (!server) throw new Error(t("registry.mcpNotFound", { name }));
    const updated = { ...server, ...setProjectVisibility(server, enabled, projectPath) };
    mcps[index] = updated;
    await writeJson(mcpRegistryFile(), mcps);
    return updated;
  });
}

export function removeManagedMcp(name: string): Promise<void> {
  return withRegistryFile(mcpRegistryFile(), async () => {
    const mcps = await readManagedMcpRegistry();
    await writeJson(mcpRegistryFile(), mcps.filter((server) => server.name !== name));
    const removed = mcps.find((server) => server.name === name);
    if (removed) await removeUnusedMcpSecrets(removed);
  });
}
