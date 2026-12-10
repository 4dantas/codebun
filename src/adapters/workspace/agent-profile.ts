import type {
  AdapterCapabilities,
  AgentParticularity,
  AgentSessionResources,
  AgentSkillItem,
} from "../../domain/agent-profile";
import type { EngineId, NativeResource } from "../../domain/types";
import { manifestField, agentManifests } from "../engines/manifest";
import type { Extension } from "./extensions";

export const staticCapabilities: Record<EngineId, AdapterCapabilities> =
  manifestField("staticCapabilities");

export function skillTrigger(engine: EngineId, name: string): string {
  return `${agentManifests[engine].skillPrefix}${name}`;
}

function matchesProfileInstruction(engine: EngineId, filename: string) {
  const { profileInstructionFiles, rulesDirectory } = agentManifests[engine];
  return (
    profileInstructionFiles.includes(filename) ||
    (!!rulesDirectory && filename.startsWith(`${rulesDirectory}/`))
  );
}

function scopeOf(origin: string): "workspace" | "user" {
  return origin.startsWith("user") ? "user" : "workspace";
}
function nativeScope(
  origin: string,
  disk?: Extension,
): "workspace" | "user" | "native" {
  if (disk) return scopeOf(disk.origin);
  if (/^user\b/i.test(origin)) return "user";
  if (/^(workspace|project)\b/i.test(origin) || origin.startsWith("/"))
    return "workspace";
  return "native";
}

function describeEngineFeatures(
  engine: EngineId,
  capabilities: AdapterCapabilities,
): AgentParticularity[] {
  return engineFeatureDescriptions[engine](capabilities);
}

function ultracodeFeature(
  capabilities: AdapterCapabilities,
  descriptionSuffix: { pt: string; en: string },
): AgentParticularity[] {
  return capabilities.ultracode !== false
    ? [
        {
          id: "ultracode",
          icon: "zap",
          title: { pt: "Esforço e UltraCode", en: "Effort and UltraCode" },
          description: {
            pt: `Ajuste o esforço de raciocínio do modelo e ative o UltraCode para tarefas difíceis. ${descriptionSuffix.pt}`,
            en: `Tune the model's reasoning effort and turn on UltraCode for hard tasks. ${descriptionSuffix.en}`,
          },
          badge: "UltraCode",
        },
      ]
    : [];
}

function claudeFeatures(
  capabilities: AdapterCapabilities,
): AgentParticularity[] {
  return [
    {
      id: "subagents",
      icon: "layers",
      title: {
        pt: "Subagentes nativos paralelos",
        en: "Parallel native subagents",
      },
      description: {
        pt: "O Claude Code delega com as ferramentas Task/Explore e roda subagentes em paralelo.",
        en: "Claude Code delegates with the Task/Explore tools and runs subagents in parallel.",
      },
      badge: capabilities.nativeSubagents ? "Subagentes nativos" : undefined,
      actionText: "Use subagentes em paralelo para explorar o projeto: ",
    },
    {
      id: "memory",
      icon: "brain",
      title: {
        pt: "Memória e regras em CLAUDE.md",
        en: "Memory and rules in CLAUDE.md",
      },
      description: {
        pt: "Regras do projeto vêm de CLAUDE.md e as skills de .claude/skills.",
        en: "Project rules come from CLAUDE.md and skills from .claude/skills.",
      },
      badge: "CLAUDE.md",
    },
    ...ultracodeFeature(capabilities, {
      pt: "Raciocínio adaptativo no Claude Code.",
      en: "Adaptive reasoning in Claude Code.",
    }),
    {
      id: "session-commands",
      icon: "terminal",
      title: {
        pt: "Comandos nativos de sessão",
        en: "Native session commands",
      },
      description: {
        pt: "Execute /compact, /context e demais comandos que a sessão anuncia.",
        en: "Run /compact, /context and the other commands the session announces.",
      },
      actionText: "/compact",
      command: "/compact",
    },
  ];
}

function codexFeatures(
  capabilities: AdapterCapabilities,
): AgentParticularity[] {
  return [
    {
      id: "skills",
      icon: "zap",
      title: { pt: "Skills com $skill", en: "Skills with $skill" },
      description: {
        pt: "Invoque skills de .codex/skills digitando $nome-da-skill.",
        en: "Call skills from .codex/skills by typing $skill-name.",
      },
      badge: "$skill",
      actionText: "$",
    },
    {
      id: "collab",
      icon: "layers",
      title: { pt: "Subagentes colaborativos", en: "Collaborative subagents" },
      description: {
        pt: "O Codex divide o trabalho em subagentes colaborativos (collab).",
        en: "Codex splits work into collaborative subagents (collab).",
      },
      badge: capabilities.nativeSubagents ? "Subagentes nativos" : undefined,
    },
    {
      id: "agents-md",
      icon: "brain",
      title: {
        pt: "Instruções hierárquicas AGENTS.md",
        en: "Hierarchical AGENTS.md instructions",
      },
      description: {
        pt: "AGENTS.md de cada pasta vale para os arquivos abaixo dela.",
        en: "Each folder's AGENTS.md applies to the files below it.",
      },
      badge: "AGENTS.md",
    },
    {
      id: "plugins",
      icon: "plug",
      title: { pt: "Plugins e servidores MCP", en: "Plugins and MCP servers" },
      description: {
        pt: "Inspecione plugins e servidores MCP da sessão com /plugins e /mcp.",
        en: "Inspect session plugins and MCP servers with /plugins and /mcp.",
      },
      actionText: "/plugins",
      command: "/plugins",
    },
    ...ultracodeFeature(capabilities, {
      pt: "Resumo de raciocínio e esforço até xhigh.",
      en: "Reasoning summary and effort up to xhigh.",
    }),
  ];
}

function antigravityFeatures(
  capabilities: AdapterCapabilities,
): AgentParticularity[] {
  return [
    {
      id: "skills",
      icon: "zap",
      title: {
        pt: "Skills e regras do Antigravity",
        en: "Antigravity skills and rules",
      },
      description: {
        pt: "Skills em .gemini/antigravity-cli/skills e regras em GEMINI.md.",
        en: "Skills in .gemini/antigravity-cli/skills and rules in GEMINI.md.",
      },
      badge: "GEMINI.md",
    },
    {
      id: "multiroot",
      icon: "layers",
      title: { pt: "ACP multi-root", en: "Multi-root ACP" },
      description: {
        pt: "Abre todas as pastas do workspace em uma única sessão ACP.",
        en: "Opens every workspace folder in a single ACP session.",
      },
      badge: capabilities.multiRoot !== false ? "Multi-root" : undefined,
    },
    {
      id: "flows",
      icon: "brain",
      title: { pt: "Fluxos /plan e /goal", en: "/plan and /goal flows" },
      description: {
        pt: "Planeje antes de editar com /plan e persiga um objetivo com /goal.",
        en: "Plan before editing with /plan and pursue an objective with /goal.",
      },
      actionText: "/mode plan",
      command: "/mode",
    },
    ...ultracodeFeature(capabilities, {
      pt: "Esforço configurável na sessão ACP.",
      en: "Configurable effort in the ACP session.",
    }),
  ];
}

function cursorFeatures(): AgentParticularity[] {
  return [
    {
      id: "rules",
      icon: "shield",
      title: { pt: "Regras do Cursor", en: "Cursor rules" },
      description: {
        pt: "Regras em .cursor/rules e .cursorrules são lidas pelo agente.",
        en: "Rules in .cursor/rules and .cursorrules are read by the agent.",
      },
      badge: ".cursor/rules",
    },
    {
      id: "skills-mcp",
      icon: "plug",
      title: { pt: "Skills e MCP do Cursor", en: "Cursor skills and MCP" },
      description: {
        pt: "Skills em .cursor/skills e servidores MCP em .cursor/mcp.json.",
        en: "Skills in .cursor/skills and MCP servers in .cursor/mcp.json.",
      },
      badge: ".cursor/mcp.json",
    },
    {
      id: "modes",
      icon: "brain",
      title: { pt: "Modos agent, plan e ask", en: "agent, plan and ask modes" },
      description: {
        pt: "Os modos nativos do ACP do Cursor seguem o modo da sessão.",
        en: "Cursor's native ACP modes follow the session mode.",
      },
      badge: "agent · plan · ask",
      actionText: "/mode plan",
      command: "/mode",
    },
  ];
}

const engineFeatureDescriptions: Record<
  EngineId,
  (capabilities: AdapterCapabilities) => AgentParticularity[]
> = {
  claude: claudeFeatures,
  codex: codexFeatures,
  antigravity: antigravityFeatures,
  cursor: () => cursorFeatures(),
};

export function buildAgentResources(input: {
  engine: EngineId;
  capabilities?: AdapterCapabilities;
  inventory: Extension[];
  native?: {
    skill?: NativeResource[];
    command?: NativeResource[];
    mcp?: NativeResource[];
    agent?: NativeResource[];
  };
}): AgentSessionResources {
  const { engine, inventory, native } = input;
  const capabilities = { ...staticCapabilities[engine], ...input.capabilities };
  const skills = mergeAgentSkills(engine, inventory, native?.skill);
  const commands = firstResourcePerName(
    (native?.command ?? []).map((command) => ({
      name: command.name,
      description: command.status || undefined,
      native: true,
    })),
  );
  const instructions = distinctInstructions(engine, inventory);
  const mcp = firstResourcePerName<AgentSessionResources["mcp"][number]>([
    ...(native?.mcp ?? []).map((server) => ({
      name: server.name,
      detail: server.status || undefined,
      scope: "native" as const,
    })),
    ...inventory
      .filter((extension) => extension.kind === "mcp")
      .map((server) => ({
        name: server.name,
        detail: server.path,
        scope: scopeOf(server.origin),
      })),
  ]);
  const agents = firstResourcePerName<AgentSessionResources["agents"][number]>([
    ...(native?.agent ?? []).map((agent) => ({
      name: agent.name,
      description: agent.status || undefined,
      path: agent.path,
      scope: "native" as const,
    })),
    ...inventory
      .filter((extension) => extension.kind === "agent")
      .map((agent) => ({
        name: agent.name,
        path: agent.path,
        scope: scopeOf(agent.origin),
      })),
  ]);
  return {
    engine,
    capabilities,
    skills,
    commands,
    instructions,
    mcp,
    agents,
    particularities: describeEngineFeatures(engine, capabilities),
  };
}

function firstResourcePerName<Resource extends { name: string }>(
  resources: Resource[],
) {
  const names = new Set<string>();
  return resources.filter(({ name }) => {
    if (names.has(name)) return false;
    names.add(name);
    return true;
  });
}

function mergeAgentSkills(
  engine: EngineId,
  inventory: Extension[],
  nativeSkills: NativeResource[] = [],
) {
  const skills: AgentSkillItem[] = [];
  for (const skill of nativeSkills) {
    const localSkill = inventory.find(
      (extension) =>
        extension.kind === "skill" &&
        (extension.path === skill.path || extension.name === skill.name),
    );
    skills.push({
      name: skill.name,
      description: skill.status || undefined,
      path: skill.path ?? localSkill?.path,
      scope: nativeScope(skill.origin, localSkill),
      trigger: skillTrigger(engine, skill.name),
    });
  }
  for (const skill of inventory.filter(
    (extension) => extension.kind === "skill",
  )) {
    skills.push({
      name: skill.name,
      path: skill.path,
      scope: scopeOf(skill.origin),
      trigger: skillTrigger(engine, skill.name),
    });
  }
  return firstResourcePerName(skills);
}

function distinctInstructions(engine: EngineId, inventory: Extension[]) {
  const paths = new Set<string>();
  return inventory
    .filter((extension) => {
      if (
        extension.kind !== "instruction" ||
        !matchesProfileInstruction(engine, extension.name) ||
        paths.has(extension.path)
      )
        return false;
      paths.add(extension.path);
      return true;
    })
    .map((instruction) => ({
      name: instruction.name,
      path: instruction.path,
      scope: scopeOf(instruction.origin),
    }));
}
