import { readdir, readFile, readlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parse } from "@iarna/toml";
import { textIn } from "../../../../src/i18n/core";
import { ACTIONS_FILE, readActions, validName } from "../../../../src/adapters/workspace/actions";
import type { RootFolder } from "../../contracts/protocol";
import type { ProjectCommand, ProjectCommands } from "../../contracts/projects";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export async function discoverCommands(
  root: RootFolder,
  locale: "pt" | "en" = "pt",
): Promise<ProjectCommands> {
  const commands: ProjectCommands = {
    rootId: root.id,
    name: root.name,
    path: root.path,
    commands: [],
  };
  if (!root.available)
    return {
      ...commands,
      error:
        locale === "pt"
          ? "Pasta do projeto indisponível."
          : "Project folder unavailable.",
    };
  const errors: string[] = [];
  const exists = (name: string) => Bun.file(join(root.path, name)).exists();
  const read = async (name: string) => {
    const file = Bun.file(join(root.path, name));
    if (!(await file.exists())) return undefined;
    if (file.size > 1_000_000)
      throw new Error(textIn(locale, "project.commands.fileTooLarge"));
    return file.text();
  };
  const add = (
    source: string,
    name: string,
    command: string[],
    description: string,
  ) => {
    if (validName(name))
      commands.commands.push({
        id: `${source}:${name}`,
        source,
        name,
        command,
        description,
      });
  };
  try {
    for (const { name, command, description } of (await readActions(root.path)).actions)
      add(ACTIONS_FILE, name, command, description);
  } catch (error) {
    errors.push(
      `${ACTIONS_FILE}: ${error instanceof Error ? error.message : error}`,
    );
  }
  try {
    const text = await read("package.json");
    if (text) {
      const pkg = JSON.parse(text);
      const declared =
        typeof pkg.packageManager === "string"
          ? pkg.packageManager.split("@")[0]
          : undefined;
      const manager =
        declared ??
        ((await exists("bun.lock")) || (await exists("bun.lockb"))
          ? "bun"
          : (await exists("pnpm-lock.yaml"))
            ? "pnpm"
            : (await exists("yarn.lock"))
              ? "yarn"
              : "npm");
      if (!["bun", "npm", "pnpm", "yarn"].includes(manager))
        throw new Error(`packageManager: ${manager}`);
      for (const [name, script] of Object.entries(object(pkg.scripts)))
        if (typeof script === "string" && script.trim())
          add("package.json", name, [manager, "run", name], script);
    }
  } catch (error) {
    errors.push(
      `package.json: ${error instanceof Error ? error.message : error}`,
    );
  }
  try {
    const text = await read("pyproject.toml");
    if (text) {
      const toml = parse(text);
      const tool = object(toml.tool);
      const poetry = object(tool.poetry);
      const useUv = (await exists("uv.lock")) || !!tool.uv;
      const usePoetry = (await exists("poetry.lock")) || !!tool.poetry;
      const prefix = useUv ? ["uv", "run"] : usePoetry ? ["poetry", "run"] : [];
      const scripts = {
        ...object(poetry.scripts),
        ...object(object(toml.project).scripts),
      };
      for (const [name, target] of Object.entries(scripts)) {
        if (!validName(name) || typeof target !== "string") continue;
        const executable =
          !prefix.length && (await exists(`.venv/bin/${name}`))
            ? join(root.path, ".venv/bin", name)
            : name;
        add("pyproject.toml", name, [...prefix, executable], target);
      }
      for (const [name, task] of Object.entries(object(object(tool.poe).tasks)))
        if (!name.startsWith("_"))
          add(
            "poe",
            name,
            [...prefix, "poe", name],
            typeof task === "string" ? task : String(object(task).help ?? name),
          );
    }
  } catch (error) {
    errors.push(
      `pyproject.toml: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (errors.length) commands.error = errors.join("\n");
  return commands;
}

export interface Running {
  pid: number;
  cwd: string;
  argv: string[];
}

export async function processes(): Promise<Running[]> {
  const pids = await readdir("/proc").catch(() => []);
  const found = await Promise.all(
    pids
      .filter((name) => /^\d+$/.test(name))
      .map(async (pid) => {
        try {
          const [cwd, cmdline] = await Promise.all([
            readlink(`/proc/${pid}/cwd`),
            readFile(`/proc/${pid}/cmdline`, "utf8"),
          ]);
          return { pid: Number(pid), cwd, argv: cmdline.split("\0").filter(Boolean) };
        } catch {
          return undefined;
        }
      }),
  );
  return found.filter((row) => row !== undefined);
}

export function markRunning(project: ProjectCommands, running: Running[]) {
  const here = running.filter((row) => resolve(row.cwd) === resolve(project.path));
  for (const command of project.commands) {
    const [program, ...args] = command.command;
    const short = args[0] === "run" ? args.slice(1) : undefined;
    const same = (a: string[], b?: string[]) =>
      !!b && a.length === b.length && a.every((part, i) => part === b[i]);
    command.pid = here.find(({ argv }) =>
      argv.some(
        (part, i) =>
          basename(part) === basename(program!) &&
          (same(argv.slice(i + 1), args) || same(argv.slice(i + 1), short)),
      ),
    )?.pid;
  }
  return project;
}
