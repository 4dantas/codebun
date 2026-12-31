import { listSkillCatalog } from "../../../../src/adapters/mcp/skill-catalog";
import { SkillLibrary } from "../../../../src/adapters/mcp/skill-library";
import {
  listManagedSkills,
  removeManagedMcp,
  removeManagedSkill,
  toggleManagedMcp,
  toggleManagedSkill,
  upsertManagedMcp,
} from "../../../../src/adapters/mcp/registry";
import { disconnectMcp, openMcpSignIn } from "../services/mcp-connections";
import { discoverAgentMcps } from "../../../../src/adapters/mcp/agent-mcp-discovery";
import { describeMcpAccess, queueMcpChanges } from "../services/mcp-access";
import { describeMcpRegistry, testManagedMcp } from "../../../../src/adapters/mcp/registry-inspection";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";

export function registryCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const skills = new SkillLibrary();
  const activeProjectPath = () => {
    const workspace = context.core.conversation.workspace;
    return workspace.folders.find((folder) => folder.id === workspace.activeRootId)?.path;
  };
  return {
    mcpRegistryList: async () => {
      const core = context.core;
      const projectPath = activeProjectPath();
      const registry = await describeMcpRegistry(projectPath);
      const access = await describeMcpAccess(core, context.liveSessions(), registry, projectPath);
      return { ...registry, access };
    },
    mcpRegistrySave: async ({ createOnly, ...input }) => {
      const server = await upsertManagedMcp(input, { createOnly });
      queueMcpChanges(context, server.name, server);
      return server;
    },
    mcpRegistryToggle: async ({ name, enabled, projectPath }) => {
      const server = await toggleManagedMcp(name, enabled, projectPath);
      queueMcpChanges(context, name, server, projectPath);
      return server;
    },
    mcpRegistryTest: ({ name, projectPath }) =>
      testManagedMcp(name, projectPath ?? activeProjectPath()),
    mcpRegistryDiscover: async () => ({
      servers: await discoverAgentMcps({
        projectPaths: context.core.conversation.workspace.folders
          .filter((folder) => folder.available)
          .map((folder) => folder.path),
      }),
    }),
    mcpRegistryRemove: async ({ name }) => {
      await removeManagedMcp(name);
      queueMcpChanges(context, name);
    },
    mcpOAuthStart: ({ name }) => openMcpSignIn(context, name),
    mcpOAuthSignOut: ({ name }) => disconnectMcp(context, name),
    skillCatalogList: (input) => listSkillCatalog(input),
    skillPreview: (input) => skills.preview(input),
    skillPackageInstall: ({ token }) => skills.install(token),
    skillRegistryList: () => listManagedSkills(),
    skillRegistryToggle: ({ name, enabled, projectPath }) =>
      toggleManagedSkill(name, enabled, projectPath),
    skillRegistryRemove: ({ name }) => removeManagedSkill(name),
  } satisfies Partial<Handlers>;
}
