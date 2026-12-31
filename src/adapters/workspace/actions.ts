import { join } from "node:path";
import { t } from "../../i18n/core";

export const ACTIONS_FILE = ".codebun/actions.json";

export interface Action {
  name: string;
  command: string[];
  description: string;
}
export interface ProjectActions {
  actions: Action[];
  runOnWorktreeCreate: Action[];
  runOnFinish: Action[];
}

export const validName = (name: string) =>
  !!name && !name.startsWith("-") && !/[\x00-\x1f]/.test(name);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(t("actions.invalidJson"));
  }
}

export async function readActions(folder: string): Promise<ProjectActions> {
  const file = Bun.file(join(folder, ACTIONS_FILE));
  if (!(await file.exists())) return { actions: [], runOnWorktreeCreate: [], runOnFinish: [] };
  if (file.size > 1_000_000) throw new Error(t("project.commands.fileTooLarge"));
  return parseActions(await file.text());
}

function commandArguments(command: unknown) {
  if (typeof command !== "string") return command;
  return command.trim() ? ["sh", "-c", command] : [];
}

const isProgramArguments = (argv: unknown): argv is string[] =>
  Array.isArray(argv) && argv.every((part) => typeof part === "string") && !!argv[0]?.trim();

function describeAction(description: unknown, command: unknown, argv: string[]) {
  if (typeof description === "string") return description;
  return typeof command === "string" ? command : argv.join(" ");
}

function parseAction(name: string, actionDefinition: unknown): Action {
  if (!validName(name)) throw new Error(t("actions.invalidName", { name: JSON.stringify(name) }));
  const { command, description } = isObject(actionDefinition) ? actionDefinition : ({} as Record<string, unknown>);
  const argv = commandArguments(command);
  if (!isProgramArguments(argv)) throw new Error(t("actions.invalidCommand", { name }));
  return { name, command: argv, description: describeAction(description, command, argv) };
}

function parseDeclaredActions(declaredActions: unknown) {
  if (!isObject(declaredActions)) throw new Error(t("actions.listNotObject"));
  return new Map(
    Object.entries(declaredActions).map(([name, actionDefinition]) => [name, parseAction(name, actionDefinition)]),
  );
}

function selectActions(names: unknown, key: string, actionsByName: Map<string, Action>) {
  if (!Array.isArray(names)) throw new Error(t("actions.notNameList", { key }));
  return names.map((name) => {
    const action = actionsByName.get(name);
    if (!action) throw new Error(t("actions.unknownAction", { key, name: JSON.stringify(name) }));
    return action;
  });
}

export function parseActions(text: string): ProjectActions {
  const actionManifest = parseJson(text);
  if (!isObject(actionManifest)) throw new Error(t("actions.notObject"));
  const actionsByName = parseDeclaredActions(actionManifest.actions ?? {});
  const readActionList = (key: "runOnWorktreeCreate" | "runOnFinish") =>
    selectActions(actionManifest[key] ?? [], key, actionsByName);
  return {
    actions: [...actionsByName.values()],
    runOnWorktreeCreate: readActionList("runOnWorktreeCreate"),
    runOnFinish: readActionList("runOnFinish"),
  };
}
