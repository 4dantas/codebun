import { homedir } from "node:os";
import { join } from "node:path";
import {
  isBuiltinEngine,
  registryEnginePrefix,
  type BuiltinEngineId,
  type Capabilities,
  type EngineId,
  type RegistryEngineId,
} from "../../domain/types";
import type { EngineCapabilities } from "../../domain/models/types";
import type { ConnectionManifest } from "../../domain/agent-connections";
import type { AgentDisplay } from "../../domain/agent-display";

export type McpConfigFormat = "json" | "toml";

export interface EngineMcpConfig {
  format: McpConfigFormat;
  homeFiles: string[];
  configDirectoryFiles: string[];
  projectFiles: string[];
  writableHomeFiles: string[];
  hasAncestorProjectConfigs: boolean;
}

export interface AgentManifest {
  id: EngineId;
  name: string;
  cliName: string;
  vendor: string;
  display: AgentDisplay;
  binary: string;
  npmPackage?: string;
  configDirectory: string;
  homeEnvironmentVariable?: string;
  extraUserDirectories?: string[];
  loginArgs: string[];
  statusArgs?: string[];
  rtkInitArgs: string[];
  skillPrefix: string;
  profileInstructionFiles: string[];
  inheritedInstructionFiles: string[];
  rulesDirectory?: string;
  mcpConfig: EngineMcpConfig;
  homepage: string;
  install?: string;
  capabilities: EngineCapabilities;
  staticCapabilities: Partial<Capabilities>;
}

export const agentManifests: Record<BuiltinEngineId, AgentManifest> = {
  codex: {
    id: "codex",
    name: "Codex",
    cliName: "Codex CLI",
    vendor: "OpenAI",
    display: {
      description: { pt: "Agente de código da OpenAI.", en: "OpenAI's coding agent.", es: "Agente de codificación de OpenAI.", fr: "Agent de codage de OpenAI." },
      brandColor: { light: 0x1f2328, dark: 0xd0d3d8 },
      icon: "openai.svg",
    },
    binary: "codex",
    npmPackage: "@openai/codex",
    configDirectory: ".codex",
    homeEnvironmentVariable: "CODEX_HOME",
    loginArgs: ["login"],
    statusArgs: ["login", "status"],
    rtkInitArgs: ["-g", "--codex"],
    skillPrefix: "$",
    profileInstructionFiles: ["AGENTS.md"],
    inheritedInstructionFiles: ["AGENTS.md", "AGENTS.override.md"],
    mcpConfig: {
      format: "toml",
      homeFiles: [],
      configDirectoryFiles: ["config.toml"],
      projectFiles: [".codex/config.toml"],
      writableHomeFiles: [".codex/config.toml"],
      hasAncestorProjectConfigs: true,
    },
    homepage: "https://developers.openai.com/codex/cli",
    install: "npm install -g @openai/codex",
    capabilities: { edits: true, imageGeneration: true, web: true },
    staticCapabilities: {
      resume: true,
      multiRoot: true,
      mcp: true,
      plan: true,
      nativeSubagents: true,
    },
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    cliName: "Claude Code",
    vendor: "Anthropic",
    display: {
      description: { pt: "Agente de código da Anthropic.", en: "Anthropic's coding agent.", es: "Agente de codificación de Anthropic.", fr: "Agent codant d'Anthropic." },
      brandColor: { light: 0xc25735, dark: 0xd97757 },
      icon: "claude.svg",
      dashboardOrder: 0,
    },
    binary: "claude",
    npmPackage: "@anthropic-ai/claude-code",
    configDirectory: ".claude",
    homeEnvironmentVariable: "CLAUDE_CONFIG_DIR",
    loginArgs: ["auth", "login"],
    statusArgs: ["auth", "status", "--json"],
    rtkInitArgs: ["-g", "--auto-patch"],
    skillPrefix: "/",
    profileInstructionFiles: ["CLAUDE.md"],
    inheritedInstructionFiles: ["CLAUDE.md", "CLAUDE.local.md"],
    mcpConfig: {
      format: "json",
      homeFiles: [".claude.json"],
      configDirectoryFiles: ["settings.json"],
      projectFiles: [".mcp.json", ".claude/settings.json"],
      writableHomeFiles: [".claude.json"],
      hasAncestorProjectConfigs: false,
    },
    homepage: "https://code.claude.com/docs/en/setup",
    install: "curl -fsSL https://claude.ai/install.sh | bash",
    capabilities: { edits: true, web: true },
    staticCapabilities: {
      resume: true,
      multiRoot: true,
      mcp: true,
      plan: true,
      nativeSubagents: true,
    },
  },
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    cliName: "Antigravity CLI",
    vendor: "Google",
    display: {
      description: { pt: "Agente de código do Google.", en: "Google's coding agent.", es: "Agente de codificación de Google.", fr: "Agent de codage de Google." },
      brandColor: { light: 0x2563eb, dark: 0x5c9dff },
      icon: "antigravity.svg",
      preservesIconColors: true,
    },
    binary: "agy",
    configDirectory: ".gemini",
    extraUserDirectories: [".gemini/config", ".gemini/antigravity-cli"],
    loginArgs: ["acp", "--login"],
    rtkInitArgs: ["--agent", "antigravity"],
    skillPrefix: "/",
    profileInstructionFiles: ["GEMINI.md", "AGENTS.md"],
    inheritedInstructionFiles: ["AGENTS.md", "GEMINI.md"],
    mcpConfig: {
      format: "json",
      homeFiles: [],
      configDirectoryFiles: [
        "settings.json",
        "antigravity/mcp_config.json",
        "config/mcp_config.json",
      ],
      projectFiles: [".gemini/settings.json"],
      writableHomeFiles: [
        ".gemini/antigravity/mcp_config.json",
        ".gemini/settings.json",
      ],
      hasAncestorProjectConfigs: false,
    },
    homepage: "https://antigravity.google/docs/cli",
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    capabilities: { edits: true, imageGeneration: true, web: true },
    staticCapabilities: {
      resume: true,
      multiRoot: true,
      mcp: true,
      plan: true,
      nativeSubagents: false,
    },
  },
  cursor: {
    id: "cursor",
    name: "Cursor",
    cliName: "Cursor CLI",
    vendor: "Anysphere",
    display: {
      description: { pt: "Agente do Cursor, com os modelos do Cursor.", en: "Cursor's agent, with Cursor's models.", es: "El agente de Cursor, con los modelos de Cursor.", fr: "Agent de Cursor, avec les modèles de Cursor." },
      brandColor: { light: 0x1f2328, dark: 0xedecec },
      icon: "cursor.svg",
    },
    binary: "cursor-agent",
    configDirectory: ".cursor",
    loginArgs: ["login"],
    statusArgs: ["status"],
    rtkInitArgs: ["-g", "--agent", "cursor"],
    skillPrefix: "/",
    profileInstructionFiles: ["AGENTS.md", ".cursorrules"],
    inheritedInstructionFiles: ["AGENTS.md", ".cursorrules"],
    rulesDirectory: ".cursor/rules",
    mcpConfig: {
      format: "json",
      homeFiles: [],
      configDirectoryFiles: ["mcp.json"],
      projectFiles: [".cursor/mcp.json"],
      writableHomeFiles: [".cursor/mcp.json"],
      hasAncestorProjectConfigs: false,
    },
    homepage: "https://cursor.com/docs/cli/overview",
    install: "curl https://cursor.com/install -fsS | bash",
    capabilities: { edits: true, web: true },
    staticCapabilities: {
      resume: true,
      multiRoot: false,
      mcp: true,
      plan: true,
      nativeSubagents: false,
    },
  },
};

const describeConnection = ({
  id,
  name,
  vendor,
  binary,
  loginArgs,
  homepage,
  install,
  capabilities,
  display,
}: AgentManifest): ConnectionManifest => ({
  id,
  name,
  vendor,
  binary,
  loginArgs,
  homepage,
  ...(install ? { install } : {}),
  capabilities,
  display,
});

export const connectionManifests = Object.fromEntries(
  Object.values(agentManifests).map((manifest) => [
    manifest.id,
    describeConnection(manifest),
  ]),
) as Record<BuiltinEngineId, ConnectionManifest>;

export interface RegistryAgentProfile {
  engine: RegistryEngineId;
  name: string;
  description: string;
  vendor: string;
  command: string;
  homepage: string;
  version: string;
}

const genericRegistryBrandColor = { light: 0x52525b, dark: 0xa1a1aa };
const registryManifests = new Map<EngineId, AgentManifest>();

export function registryAgentManifest(profile: RegistryAgentProfile): AgentManifest {
  return {
    id: profile.engine,
    name: profile.name,
    cliName: profile.name,
    vendor: profile.vendor,
    display: {
      description: { pt: profile.description, en: profile.description, es: profile.description, fr: profile.description },
      brandColor: genericRegistryBrandColor,
      icon: "acp.svg",
    },
    binary: profile.command,
    configDirectory: join(".acp", profile.engine.slice(registryEnginePrefix.length)),
    loginArgs: [],
    rtkInitArgs: [],
    skillPrefix: "/",
    profileInstructionFiles: ["AGENTS.md"],
    inheritedInstructionFiles: ["AGENTS.md"],
    mcpConfig: {
      format: "json",
      homeFiles: [],
      configDirectoryFiles: [],
      projectFiles: [],
      writableHomeFiles: [],
      hasAncestorProjectConfigs: false,
    },
    homepage: profile.homepage,
    capabilities: { edits: true, web: false },
    staticCapabilities: {
      resume: false,
      multiRoot: true,
      mcp: true,
      plan: false,
      nativeSubagents: false,
    },
  };
}

export function rememberRegistryManifests(profiles: RegistryAgentProfile[]) {
  registryManifests.clear();
  for (const profile of profiles)
    registryManifests.set(profile.engine, registryAgentManifest(profile));
}

export function agentManifest(engine: EngineId): AgentManifest {
  if (isBuiltinEngine(engine)) return agentManifests[engine];
  const name = engine.slice(registryEnginePrefix.length);
  return (
    registryManifests.get(engine) ??
    registryAgentManifest({
      engine,
      name,
      description: "",
      vendor: "",
      command: name,
      homepage: "",
      version: "",
    })
  );
}

export function connectionManifest(engine: EngineId): ConnectionManifest {
  return describeConnection(agentManifest(engine));
}


export function resolveEngineHome(
  engine: EngineId,
  customHome?: string,
): string {
  const { configDirectory, homeEnvironmentVariable } = agentManifest(engine);
  if (customHome) return join(customHome, configDirectory);
  const configuredHome = homeEnvironmentVariable
    ? process.env[homeEnvironmentVariable]
    : undefined;
  return configuredHome || join(homedir(), configDirectory);
}

export function listUserMcpConfigPaths(
  engine: EngineId,
  customHome?: string,
): string[] {
  const home = customHome || homedir();
  const engineHome = resolveEngineHome(engine, customHome);
  const { homeFiles, configDirectoryFiles } = agentManifest(engine).mcpConfig;
  return [
    ...homeFiles.map((file) => join(home, file)),
    ...configDirectoryFiles.map((file) => join(engineHome, file)),
  ];
}
