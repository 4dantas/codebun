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

export function parseActions(text: string): ProjectActions {
  const actionManifest = parseJson(text);
  if (!isObject(actionManifest)) throw new Error(t("actions.notObject"));
  const declaredActions = actionManifest.actions ?? {};
  if (!isObject(declaredActions)) throw new Error(t("actions.listNotObject"));
  const actionsByName = new Map<string, Action>();
  for (const [name, actionDefinition] of Object.entries(declaredActions)) {
    if (!validName(name)) throw new Error(t("actions.invalidName", { name: JSON.stringify(name) }));
    const { command, description } = isObject(actionDefinition) ? actionDefinition : ({} as Record<string, unknown>);
    const argv =
      typeof command === "string" ? (command.trim() ? ["sh", "-c", command] : []) : command;
    if (!Array.isArray(argv) || !argv.every((part) => typeof part === "string") || !argv[0]?.trim())
      throw new Error(t("actions.invalidCommand", { name }));
    actionsByName.set(name, {
      name,
      command: argv,
      description:
        typeof description === "string"
          ? description
          : typeof command === "string"
            ? command
            : argv.join(" "),
    });
  }
  const readActionList = (key: "runOnWorktreeCreate" | "runOnFinish") => {
    const names = actionManifest[key] ?? [];
    if (!Array.isArray(names)) throw new Error(t("actions.notNameList", { key }));
    return names.map((name) => {
      const action = actionsByName.get(name);
      if (!action) throw new Error(t("actions.unknownAction", { key, name: JSON.stringify(name) }));
      return action;
    });
  };
  return {
    actions: [...actionsByName.values()],
    runOnWorktreeCreate: readActionList("runOnWorktreeCreate"),
    runOnFinish: readActionList("runOnFinish"),
  };
}
