import type { Locale } from "../../../../src/i18n";
import { readdir, readFile, readlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parse } from "@iarna/toml";
import { textIn } from "../../../../src/i18n/core";
import { ACTIONS_FILE, readActions, validName } from "../../../../src/adapters/workspace/actions";
import type { RootFolder } from "../../contracts/protocol";
import type { ProjectCommand, ProjectCommands } from "../../contracts/projects";

const PACKAGE_MANIFEST = "package.json";
const PYTHON_MANIFEST = "pyproject.toml";
const MAX_MANIFEST_BYTES = 1_000_000;

const readRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export async function discoverCommands(
  root: RootFolder,
  locale: Locale = "pt",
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
      error: textIn(locale, "project.folderUnavailable"),
    };
  const errors: string[] = [];
  const discoverSource = async (
    source: string,
    appendCommands: () => Promise<void>,
  ) => {
    try {
      await appendCommands();
    } catch (error) {
      errors.push(`${source}: ${error instanceof Error ? error.message : error}`);
    }
  };
  await discoverSource(ACTIONS_FILE, () =>
    appendWorkspaceActions(root.path, commands.commands),
  );
  await discoverSource(PACKAGE_MANIFEST, () =>
    appendPackageScripts(root.path, locale, commands.commands),
  );
  await discoverSource(PYTHON_MANIFEST, () =>
    appendPythonCommands(root.path, locale, commands.commands),
  );
  if (errors.length) commands.error = errors.join("\n");
  return commands;
}

function projectFileExists(path: string, fileName: string) {
  return Bun.file(join(path, fileName)).exists();
}

async function readManifest(path: string, fileName: string, locale: Locale) {
  const file = Bun.file(join(path, fileName));
  if (!(await file.exists())) return undefined;
  if (file.size > MAX_MANIFEST_BYTES)
    throw new Error(textIn(locale, "project.commands.fileTooLarge"));
  return file.text();
}

function appendCommand(
  commands: ProjectCommand[],
  source: string,
  { name, command, description }: Pick<ProjectCommand, "name" | "command" | "description">,
) {
  if (validName(name))
    commands.push({ id: `${source}:${name}`, source, name, command, description });
}

async function appendWorkspaceActions(path: string, commands: ProjectCommand[]) {
  const { actions } = await readActions(path);
  for (const action of actions) appendCommand(commands, ACTIONS_FILE, action);
}

async function resolvePackageManager(path: string, declaration: unknown) {
  if (typeof declaration === "string") {
    const manager = declaration.split("@")[0];
    if (!["bun", "npm", "pnpm", "yarn"].includes(manager))
      throw new Error(`packageManager: ${manager}`);
    return manager;
  }
  if (
    (await projectFileExists(path, "bun.lock")) ||
    (await projectFileExists(path, "bun.lockb"))
  )
    return "bun";
  if (await projectFileExists(path, "pnpm-lock.yaml")) return "pnpm";
  if (await projectFileExists(path, "yarn.lock")) return "yarn";
  return "npm";
}

async function appendPackageScripts(
  path: string,
  locale: Locale,
  commands: ProjectCommand[],
) {
  const text = await readManifest(path, PACKAGE_MANIFEST, locale);
  if (!text) return;
  const manifest = JSON.parse(text);
  const manager = await resolvePackageManager(path, manifest.packageManager);
  for (const [name, script] of Object.entries(readRecord(manifest.scripts)))
    if (typeof script === "string" && script.trim())
      appendCommand(commands, PACKAGE_MANIFEST, {
        name,
        command: [manager, "run", name],
        description: script,
      });
}

async function resolvePythonRunner(path: string, tool: Record<string, unknown>) {
  const shouldUseUv = (await projectFileExists(path, "uv.lock")) || !!tool.uv;
  const shouldUsePoetry = (await projectFileExists(path, "poetry.lock")) || !!tool.poetry;
  if (shouldUseUv) return ["uv", "run"];
  if (shouldUsePoetry) return ["poetry", "run"];
  return [];
}

async function appendPythonCommands(
  path: string,
  locale: Locale,
  commands: ProjectCommand[],
) {
  const text = await readManifest(path, PYTHON_MANIFEST, locale);
  if (!text) return;
  const manifest = parse(text);
  const tool = readRecord(manifest.tool);
  const poetry = readRecord(tool.poetry);
  const prefix = await resolvePythonRunner(path, tool);
  const scripts = {
    ...readRecord(poetry.scripts),
    ...readRecord(readRecord(manifest.project).scripts),
  };
  for (const [name, target] of Object.entries(scripts)) {
    if (!validName(name) || typeof target !== "string") continue;
    const executable =
      !prefix.length && (await projectFileExists(path, `.venv/bin/${name}`))
        ? join(path, ".venv/bin", name)
        : name;
    appendCommand(commands, PYTHON_MANIFEST, {
      name,
      command: [...prefix, executable],
      description: target,
    });
  }
  appendPoeTasks(commands, prefix, readRecord(tool.poe).tasks);
}

function appendPoeTasks(commands: ProjectCommand[], prefix: string[], tasks: unknown) {
  for (const [name, task] of Object.entries(readRecord(tasks)))
    if (!name.startsWith("_"))
      appendCommand(commands, "poe", {
        name,
        command: [...prefix, "poe", name],
        description: typeof task === "string" ? task : String(readRecord(task).help ?? name),
      });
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
