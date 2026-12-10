import { join } from "node:path";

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

export async function readActions(folder: string): Promise<ProjectActions> {
  const file = Bun.file(join(folder, ACTIONS_FILE));
  if (!(await file.exists())) return { actions: [], runOnWorktreeCreate: [], runOnFinish: [] };
  if (file.size > 1_000_000) throw new Error("file too large");
  return parseActions(await file.text());
}

export function parseActions(text: string): ProjectActions {
  const actionManifest: unknown = JSON.parse(text);
  if (!isObject(actionManifest)) throw new Error("expected a JSON object");
  const declaredActions = actionManifest.actions ?? {};
  if (!isObject(declaredActions)) throw new Error("actions: expected an object");
  const actionsByName = new Map<string, Action>();
  for (const [name, actionDefinition] of Object.entries(declaredActions)) {
    if (!validName(name)) throw new Error(`actions: invalid name ${JSON.stringify(name)}`);
    const { command, description } = isObject(actionDefinition) ? actionDefinition : ({} as Record<string, unknown>);
    const argv =
      typeof command === "string" ? (command.trim() ? ["sh", "-c", command] : []) : command;
    if (!Array.isArray(argv) || !argv.every((part) => typeof part === "string") || !argv[0]?.trim())
      throw new Error(`actions.${name}: command must be a non-empty string or array of strings`);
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
    if (!Array.isArray(names)) throw new Error(`${key}: expected an array of action names`);
    return names.map((name) => {
      const action = actionsByName.get(name);
      if (!action) throw new Error(`${key}: unknown action ${JSON.stringify(name)}`);
      return action;
    });
  };
  return {
    actions: [...actionsByName.values()],
    runOnWorktreeCreate: readActionList("runOnWorktreeCreate"),
    runOnFinish: readActionList("runOnFinish"),
  };
}
