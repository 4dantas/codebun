import { engines, type EngineId } from "../../domain/types";
import { coreLocale, textIn, type CoreKey } from "../../i18n/core";
import type { Locale } from "../../i18n";

type ArgumentHint = (locale: Locale, engineNames: string) => string;
type HintKey = Extract<CoreKey, `hint.${string}`>;

interface SlashCommandDefinition {
  name: `/${string}`;
  descriptionKey: Extract<CoreKey, `slash.${string}`>;
  behavior: "menu" | "argument" | "explicit";
  argumentHint?: string | ArgumentHint;
  desktopOnly?: true;
  showInPalette?: false;
}

const localizedHint = (key: HintKey): ArgumentHint => (locale) => textIn(locale, key);
const agentHint: ArgumentHint = (_, engineNames) => engineNames;

const commandDefinitions = [
  { name: "/btw", descriptionKey: "slash.btw", behavior: "argument", desktopOnly: true, argumentHint: localizedHint("hint.text") },
  { name: "/help", descriptionKey: "slash.help", behavior: "menu" },
  { name: "/agent", descriptionKey: "slash.agent", behavior: "menu", argumentHint: agentHint },
  { name: "/model", descriptionKey: "slash.model", behavior: "menu", argumentHint: localizedHint("hint.model") },
  { name: "/effort", descriptionKey: "slash.effort", behavior: "menu", argumentHint: localizedHint("hint.level") },
  { name: "/mode", descriptionKey: "slash.mode", behavior: "menu", argumentHint: "goal|plan|auto" },
  { name: "/ultracode", descriptionKey: "slash.ultracode", behavior: "menu", argumentHint: "on|off" },
  { name: "/usage", descriptionKey: "slash.usage", behavior: "menu" },
  { name: "/goal", descriptionKey: "slash.goal", behavior: "menu", argumentHint: "status|pause|resume" },
  { name: "/workspace", descriptionKey: "slash.workspace", behavior: "menu", argumentHint: localizedHint("hint.path") },
  { name: "/sessions", descriptionKey: "slash.sessions", behavior: "menu" },
  { name: "/agents", descriptionKey: "slash.agents", behavior: "menu" },
  { name: "/work", descriptionKey: "slash.work", behavior: "menu" },
  { name: "/files", descriptionKey: "slash.files", behavior: "menu" },
  { name: "/diff", descriptionKey: "slash.diff", behavior: "argument", argumentHint: "ID" },
  { name: "/skills", descriptionKey: "slash.skills", behavior: "argument", argumentHint: localizedHint("hint.skillSearch") },
  { name: "/plugins", descriptionKey: "slash.plugins", behavior: "menu" },
  { name: "/mcp", descriptionKey: "slash.mcp", behavior: "menu", argumentHint: localizedHint("hint.mcpImport") },
  { name: "/native", descriptionKey: "slash.native", behavior: "menu" },
  { name: "/history", descriptionKey: "slash.history", behavior: "menu" },
  { name: "/search", descriptionKey: "slash.search", behavior: "argument", argumentHint: localizedHint("hint.text") },
  { name: "/new", descriptionKey: "slash.new", behavior: "explicit" },
  { name: "/login", descriptionKey: "slash.login", behavior: "explicit", argumentHint: agentHint },
  { name: "/message", descriptionKey: "slash.message", behavior: "argument", argumentHint: localizedHint("hint.idText") },
  { name: "/stop", descriptionKey: "slash.stop", behavior: "argument", argumentHint: "ID" },
  { name: "/review", descriptionKey: "slash.review", behavior: "argument", argumentHint: "ID" },
  { name: "/best-of-n", descriptionKey: "slash.bestOfN", behavior: "argument", argumentHint: localizedHint("hint.bestOfN") },
  { name: "/skill", descriptionKey: "slash.skill", behavior: "argument", argumentHint: localizedHint("hint.skillPath") },
  { name: "/reconcile", descriptionKey: "slash.reconcile", behavior: "menu" },
  { name: "/quit", descriptionKey: "slash.quit", behavior: "explicit" },
] as const satisfies readonly SlashCommandDefinition[];

type DeclaredSlashCommand = (typeof commandDefinitions)[number];
export type SlashCommandName = DeclaredSlashCommand["name"];
export type DesktopSlashCommandName = Extract<DeclaredSlashCommand, { desktopOnly: true }>["name"];

export interface SlashCommand {
  name: SlashCommandDefinition["name"];
  description: string;
  argumentHint?: string;
  behavior: SlashCommandDefinition["behavior"];
}

function describeCommand(
  definition: SlashCommandDefinition,
  locale: Locale,
  engineNames: string,
): SlashCommand {
  const { name, descriptionKey, argumentHint, behavior } = definition;
  const hint = typeof argumentHint === "function" ? argumentHint(locale, engineNames) : argumentHint;
  return { name, description: textIn(locale, descriptionKey), behavior, ...(hint && { argumentHint: hint }) };
}

export function slashCommands(isDesktop = false): readonly SlashCommand[] {
  const engineNames = engines.join("|");
  return commandDefinitions
    .filter((definition: SlashCommandDefinition) => isDesktop || !definition.desktopOnly)
    .map((definition) => describeCommand(definition, coreLocale(), engineNames));
}

export function slashCommandCatalog(agentIds: readonly EngineId[]) {
  const engineNames = agentIds.join("|");
  const describeForBothLocales = (definition: SlashCommandDefinition) => {
    const portuguese = describeCommand(definition, "pt", engineNames);
    const english = describeCommand(definition, "en", engineNames);
    return {
      name: definition.name,
      description: { pt: portuguese.description, en: english.description },
      argumentHint: { pt: portuguese.argumentHint ?? "", en: english.argumentHint ?? "" },
      opensMenu: definition.behavior === "menu",
      showInPalette: definition.showInPalette ?? true,
    };
  };
  return {
    group: { pt: textIn("pt", "slash.group"), en: textIn("en", "slash.group") },
    commands: commandDefinitions.map(describeForBothLocales),
  };
}

export function commandSuggestions(text: string, isDesktop = false): SlashCommand[] {
  if (!/^\/[a-z-]*$/i.test(text)) return [];
  const prefix = text.toLowerCase();
  return slashCommands(isDesktop)
    .filter((command) => command.name.startsWith(prefix))
    .sort((a, b) => Number(b.name === prefix) - Number(a.name === prefix));
}
