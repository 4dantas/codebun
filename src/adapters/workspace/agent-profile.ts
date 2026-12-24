import type {
  AdapterCapabilities,
  AgentParticularity,
  AgentSessionResources,
  AgentSkillItem,
} from "../../domain/agent-profile";
import type { EngineId, NativeResource } from "../../domain/types";
import { agentManifest } from "../engines/manifest";
import type { Extension } from "./extensions";


export function skillTrigger(engine: EngineId, name: string): string {
  return `${agentManifest(engine).skillPrefix}${name}`;
}

function matchesProfileInstruction(engine: EngineId, filename: string) {
  const { profileInstructionFiles, rulesDirectory } = agentManifest(engine);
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
  descriptionSuffix: { pt: string; en: string; es?: string; fr?: string; de?: string },
): AgentParticularity[] {
  return capabilities.ultracode !== false
    ? [
        {
          id: "ultracode",
          icon: "zap",
          title: { pt: "Esforço e UltraCode", en: "Effort and UltraCode", es: "Esfuerzo y UltraCode", fr: "Effort et UltraCode", de: "Denkaufwand und UltraCode" },
          description: {
            pt: `Ajuste o esforço de raciocínio do modelo e ative o UltraCode para tarefas difíceis. ${descriptionSuffix.pt}`,
            en: `Tune the model's reasoning effort and turn on UltraCode for hard tasks. ${descriptionSuffix.en}`,
            es: `Ajusta el esfuerzo de razonamiento del modelo y activa UltraCode para tareas difíciles. ${descriptionSuffix.es ?? descriptionSuffix.en}`,
            de: `Passe den Denkaufwand des Modells an und aktiviere UltraCode für schwierige Aufgaben. ${descriptionSuffix.de ?? descriptionSuffix.en}`,
            fr: `Réglez l’effort de raisonnement du modèle et activez UltraCode pour les tâches difficiles. ${descriptionSuffix.fr ?? descriptionSuffix.en}`,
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
        en: "Parallel native subagents", es: "Subagentes nativos paralelos", fr: "Sous-agents natifs parallèles", de: "Parallele native Teilagenten",
      },
      description: {
        pt: "O Claude Code delega com as ferramentas Task/Explore e roda subagentes em paralelo.",
        en: "Claude Code delegates with the Task/Explore tools and runs subagents in parallel.", es: "Claude Code delega con las herramientas Task/Explore y ejecuta subagentes en paralelo.", fr: "Claude Code délègue avec les outils Task/Explore et exécute des sous-agents en parallèle.", de: "Claude Code delegiert mit den Tools Task und Explore und führt Teilagenten parallel aus.",
      },
      badge: capabilities.nativeSubagents ? "Subagentes nativos" : undefined,
      actionText: "Use subagentes em paralelo para explorar o projeto: ",
    },
    {
      id: "memory",
      icon: "brain",
      title: {
        pt: "Memória e regras em CLAUDE.md",
        en: "Memory and rules in CLAUDE.md", es: "Memoria y reglas en CLAUDE.md", fr: "Mémoire et règles dans CLAUDE.md", de: "Gedächtnis und Regeln in CLAUDE.md",
      },
      description: {
        pt: "Regras do projeto vêm de CLAUDE.md e as skills de .claude/skills.",
        en: "Project rules come from CLAUDE.md and skills from .claude/skills.", es: "Las reglas del proyecto provienen de CLAUDE.md y las habilidades de .claude/skills.", fr: "Les règles de projet proviennent de CLAUDE.md et les compétences de .claude/skills.", de: "Projektregeln stammen aus CLAUDE.md und Skills aus .claude/skills.",
      },
      badge: "CLAUDE.md",
    },
    ...ultracodeFeature(capabilities, {
      pt: "Raciocínio adaptativo no Claude Code.",
      en: "Adaptive reasoning in Claude Code.", es: "Razonamiento adaptativo en el Claude Code.", fr: "Raisonnement adaptatif dans Claude Code.", de: "Adaptiver Denkaufwand in Claude Code.",
    }),
    {
      id: "session-commands",
      icon: "terminal",
      title: {
        pt: "Comandos nativos de sessão",
        en: "Native session commands", es: "Comandos de sesión nativos", fr: "Commandes de session natives", de: "Native Sitzungsbefehle",
      },
      description: {
        pt: "Execute /compact, /context e demais comandos que a sessão anuncia.",
        en: "Run /compact, /context and the other commands the session announces.", es: "Ejecuta /compact, /context y los demás comandos que anuncia la sesión.", fr: "Exécutez /compact, /context et les autres commandes annoncées par la session.", de: "Führe /compact, /context und weitere in der Sitzung verfügbare Befehle aus.",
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
      title: { pt: "Skills com $skill", en: "Skills with $skill", es: "Habilidades con $skill", fr: "Compétences avec $skill", de: "Skills mit $skill" },
      description: {
        pt: "Invoque skills de .codex/skills digitando $nome-da-skill.",
        en: "Call skills from .codex/skills by typing $skill-name.", es: "Llama a habilidades de .codex/skills escribiendo $skill-name.", fr: "Appelez les compétences de .codex/skills en tapant $skill-name.", de: "Rufe Skills aus .codex/skills mit $skill-name auf.",
      },
      badge: "$skill",
      actionText: "$",
    },
    {
      id: "collab",
      icon: "layers",
      title: { pt: "Subagentes colaborativos", en: "Collaborative subagents", es: "Subagentes colaborativos", fr: "Sous-agents collaboratifs", de: "Zusammenarbeit von Teilagenten" },
      description: {
        pt: "O Codex divide o trabalho em subagentes colaborativos (collab).",
        en: "Codex splits work into collaborative subagents (collab).", es: "Codex divide el trabajo en subagentes colaborativos (collab).", fr: "Codex divise le travail en sous-agents collaboratifs (collab).", de: "Codex verteilt die Arbeit auf Teilagenten, die zusammenarbeiten (collab).",
      },
      badge: capabilities.nativeSubagents ? "Subagentes nativos" : undefined,
    },
    {
      id: "agents-md",
      icon: "brain",
      title: {
        pt: "Instruções hierárquicas AGENTS.md",
        en: "Hierarchical AGENTS.md instructions", es: "Instrucciones jerárquicas de AGENTS.md", fr: "Instructions hiérarchiques AGENTS.md", de: "Hierarchische Anweisungen in AGENTS.md",
      },
      description: {
        pt: "AGENTS.md de cada pasta vale para os arquivos abaixo dela.",
        en: "Each folder's AGENTS.md applies to the files below it.", es: "El archivo AGENTS.md de cada carpeta se aplica a los archivos que se encuentran debajo.", fr: "Le fichier AGENTS.md de chaque dossier s'applique aux fichiers situés en dessous.", de: "Die AGENTS.md eines Ordners gilt für alle darin und darunter liegenden Dateien.",
      },
      badge: "AGENTS.md",
    },
    {
      id: "plugins",
      icon: "plug",
      title: { pt: "Plugins e servidores MCP", en: "Plugins and MCP servers", es: "Plugins y servidores de MCP", fr: "Plugins et serveurs MCP", de: "Plugins und MCP-Server" },
      description: {
        pt: "Inspecione plugins e servidores MCP da sessão com /plugins e /mcp.",
        en: "Inspect session plugins and MCP servers with /plugins and /mcp.", es: "Inspeccione los plugins de sesión y los servidores de MCP con /plugins y /mcp.", fr: "Inspectez les plugins de session et les serveurs MCP avec /plugins et /mcp.", de: "Prüfe die Plugins und MCP-Server der Sitzung mit /plugins und /mcp.",
      },
      actionText: "/plugins",
      command: "/plugins",
    },
    ...ultracodeFeature(capabilities, {
      pt: "Resumo de raciocínio e esforço até xhigh.",
      en: "Reasoning summary and effort up to xhigh.", es: "Resumen de razonamiento y esfuerzo hasta xhigh.", fr: "Raisonnement résumé et effort jusqu'à xhigh.", de: "Zusammenfassung des Denkprozesses und Denkaufwand bis xhigh.",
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
        en: "Antigravity skills and rules", es: "Habilidades y reglas de Antigravity", fr: "Compétences et règles de Antigravity", de: "Skills und Regeln von Antigravity",
      },
      description: {
        pt: "Skills em .gemini/antigravity-cli/skills e regras em GEMINI.md.",
        en: "Skills in .gemini/antigravity-cli/skills and rules in GEMINI.md.", es: "Habilidades en .gemini/antigravity-cli/skills y reglas en GEMINI.md.", fr: "Compétences en .gemini/antigravity-cli/skills et règles dans GEMINI.md.", de: "Skills in .gemini/antigravity-cli/skills und Regeln in GEMINI.md.",
      },
      badge: "GEMINI.md",
    },
    {
      id: "multiroot",
      icon: "layers",
      title: { pt: "ACP multi-root", en: "Multi-root ACP", es: "ACP multiraíz", fr: "Multi-racine ACP", de: "ACP mit mehreren Stammordnern" },
      description: {
        pt: "Abre todas as pastas do projeto em uma única sessão ACP.",
        en: "Opens every project folder in a single ACP session.", es: "Abre cada carpeta de proyecto en una sola sesión de ACP.", fr: "Ouvre chaque dossier de projet dans une seule session ACP.", de: "Öffnet alle Projektordner in einer einzigen ACP-Sitzung.",
      },
      badge: capabilities.multiRoot !== false ? "Multi-root" : undefined,
    },
    {
      id: "flows",
      icon: "brain",
      title: { pt: "Fluxos /plan e /goal", en: "/plan and /goal flows", es: "Flujos de /plan y /goal", fr: "Flux de /plan et /goal", de: "Abläufe mit /plan und /goal" },
      description: {
        pt: "Planeje antes de editar com /plan e persiga um objetivo com /goal.",
        en: "Plan before editing with /plan and pursue an objective with /goal.", es: "Planifique antes de editar con /plan y persiga un objetivo con /goal.", fr: "Planifier avant d’éditer avec /plan et poursuivre un objectif avec /goal.", de: "Plane vor dem Bearbeiten mit /plan und verfolge mit /goal ein Ziel.",
      },
      actionText: "/mode plan",
      command: "/mode",
    },
    ...ultracodeFeature(capabilities, {
      pt: "Esforço configurável na sessão ACP.",
      en: "Configurable effort in the ACP session.", es: "Esfuerzo configurable en la sesión de ACP.", fr: "Effort configurable lors de la session de ACP.", de: "Konfigurierbarer Denkaufwand in der ACP-Sitzung.",
    }),
  ];
}

function cursorFeatures(): AgentParticularity[] {
  return [
    {
      id: "rules",
      icon: "shield",
      title: { pt: "Regras do Cursor", en: "Cursor rules", es: "Reglas de Cursor", fr: "Règles de Cursor", de: "Cursor-Regeln" },
      description: {
        pt: "Regras em .cursor/rules e .cursorrules são lidas pelo agente.",
        en: "Rules in .cursor/rules and .cursorrules are read by the agent.", es: "Las reglas en .cursor/rules y .cursorrules son leídas por el agente.", fr: "Les règles dans .cursor/rules et .cursorrules sont lues par l'agent.", de: "Der Agent liest die Regeln aus .cursor/rules und .cursorrules.",
      },
      badge: ".cursor/rules",
    },
    {
      id: "skills-mcp",
      icon: "plug",
      title: { pt: "Skills e MCP do Cursor", en: "Cursor skills and MCP", es: "Habilidades de Cursor y MCP", fr: "Cursor compétences et MCP", de: "Skills und MCP von Cursor" },
      description: {
        pt: "Skills em .cursor/skills e servidores MCP em .cursor/mcp.json.",
        en: "Skills in .cursor/skills and MCP servers in .cursor/mcp.json.", es: "Habilidades en .cursor/skills y servidores MCP en .cursor/mcp.json.", fr: "Compétences en .cursor/skills et serveurs MCP en .cursor/mcp.json.", de: "Skills in .cursor/skills und MCP-Server in .cursor/mcp.json.",
      },
      badge: ".cursor/mcp.json",
    },
    {
      id: "modes",
      icon: "brain",
      title: { pt: "Modos agent, plan e ask", en: "agent, plan and ask modes", es: "Modos agent, plan y ask", fr: "Modes agent, plan et ask", de: "Modi agent, plan und ask" },
      description: {
        pt: "Os modos nativos do ACP do Cursor seguem o modo da sessão.",
        en: "Cursor's native ACP modes follow the session mode.", es: "Los modos ACP nativos de Cursor siguen el modo de sesión.", fr: "Les modes ACP natifs de Cursor suivent le mode de la session.", de: "Die nativen ACP-Modi von Cursor richten sich nach dem Sitzungsmodus.",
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
  opencode: () => [],
  "acp:qwen-code": () => [],
  "acp:kimi-code": () => [],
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
  const capabilities = { ...agentManifest(engine).staticCapabilities, ...input.capabilities };
  const skills = mergeAgentSkills(engine, inventory, native?.skill);
  const commands = firstResourcePerName(
    (native?.command ?? []).map((command) => ({
      name: command.name,
      description: command.description || command.status || undefined,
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
      description: skill.description ?? localSkill?.description,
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
      description: skill.description,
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
