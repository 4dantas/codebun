import { join } from "node:path";
import { hostMessages } from "./host-i18n";
import type { HostContext } from "../api/host";
import type { Notices, Runner, TestCommand } from "./shared";

interface Project {
  context: HostContext<Notices>;
  root: string;
}

const readProjectFile = ({ context, root }: Project, name: string) =>
  context.readFile(join(root, name));

async function hasAnyFile(project: Project, names: string[]) {
  for (const name of names)
    if ((await readProjectFile(project, name)) !== undefined) return true;
  return false;
}

const lockfileManagers: [manager: string, lockfiles: string[]][] = [
  ["bun", ["bun.lock", "bun.lockb"]],
  ["pnpm", ["pnpm-lock.yaml"]],
  ["yarn", ["yarn.lock"]],
];

async function lockfileManager(project: Project) {
  for (const [manager, lockfiles] of lockfileManagers)
    if (await hasAnyFile(project, lockfiles)) return manager;
  return "npm";
}

const scriptRunners: [pattern: RegExp, runner: Runner][] = [
  [/\bbun\s+test\b/, "bun"],
  [/\bvitest\b/, "vitest"],
  [/\bjest\b/, "jest"],
];

const scriptRunner = (script: string): Runner =>
  scriptRunners.find(([pattern]) => pattern.test(script))?.[1] ?? "script";

async function scriptCommand(
  project: Project,
  script: string,
  declaredManager: unknown,
): Promise<TestCommand> {
  const runner = scriptRunner(script);
  const manager =
    typeof declaredManager === "string"
      ? declaredManager.split("@")[0]!
      : await lockfileManager(project);
  if (!["bun", "npm", "pnpm", "yarn"].includes(manager))
    throw new Error(hostMessages[project.context.locale()].unknownManager);
  return {
    runner,
    command: [manager, "run", "test"],
    separator: manager === "npm",
  };
}

function dependencyCommand(packageJson: any): TestCommand | undefined {
  const dependencies = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
  };
  if (dependencies.vitest)
    return {
      runner: "vitest",
      command: ["bun", "x", "--no-install", "vitest", "run"],
    };
  if (dependencies.jest)
    return {
      runner: "jest",
      command: ["bun", "x", "--no-install", "jest", "--runInBand"],
    };
}

async function packageCommand(project: Project) {
  const manifestText = await readProjectFile(project, "package.json");
  if (!manifestText) return;
  const packageJson = JSON.parse(manifestText);
  const script = packageJson.scripts?.test;
  if (typeof script === "string" && !script.includes("no test specified"))
    return scriptCommand(project, script, packageJson.packageManager);
  return dependencyCommand(packageJson);
}

const markerCommands: [markers: string[], runner: Runner, command: string[]][] = [
  [["Cargo.toml"], "cargo", ["cargo", "test"]],
  [["go.mod"], "go", ["go", "test"]],
  [["pytest.ini", "pyproject.toml", "setup.cfg", "conftest.py"], "pytest", ["python", "-m", "pytest", "-v"]],
  [["bunfig.toml"], "bun", ["bun", "test"]],
];

async function markerCommand(project: Project): Promise<TestCommand | undefined> {
  for (const [markers, runner, command] of markerCommands)
    if (await hasAnyFile(project, markers)) return { runner, command: [...command] };
}

export async function detectTestCommand(context: HostContext<Notices>, root: string) {
  const project = { context, root };
  return (await packageCommand(project)) ?? markerCommand(project);
}
