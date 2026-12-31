import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverCommands, markRunning } from "../src/host/commands/project-commands";
import { Containers, parseContainers } from "../src/host/workspace/containers";
import type { RootFolder } from "../src/contracts/protocol";
import type { ProjectCommands } from "../src/contracts/projects";

const cleanup: string[] = [];
afterEach(async () => {
  for (const path of cleanup.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function createProjectRoot() {
  const path = await mkdtemp(join(tmpdir(), "cb-project-"));
  cleanup.push(path);
  return {
    id: path,
    name: "Project",
    path,
    available: true,
  } satisfies RootFolder;
}
test("Discovers valid package scripts with the declared package manager without running them", async () => {
  const root = await createProjectRoot();
  await Bun.write(join(root.path, "bun.lock"), "");
  await Bun.write(
    join(root.path, "package.json"),
    JSON.stringify({
      packageManager: "pnpm@10.0.0",
      scripts: {
        build: "echo build",
        dev: "server",
        "name with spaces": "echo ok",
        "--eval": "bad",
        blank: "",
        invalid: false,
      },
    }),
  );
  const project = await discoverCommands(root);
  expect(project.error).toBeUndefined();
  expect(
    project.commands.map((projectCommand) => projectCommand.command),
  ).toEqual([
    ["pnpm", "run", "build"],
    ["pnpm", "run", "dev"],
    ["pnpm", "run", "name with spaces"],
  ]);
  expect(await Bun.file(join(root.path, "build")).exists()).toBe(false);
});
test("Lists commands in source order and keeps later sources when actions JSON is invalid", async () => {
  const root = await createProjectRoot();
  await Bun.write(join(root.path, "package.json"), '{"scripts":{"build":"x"}}');
  await Bun.write(
    join(root.path, "pyproject.toml"),
    '[project.scripts]\nserve = "app:main"\n[tool.poe.tasks]\ncheck = "ruff check"\n',
  );
  const file = join(root.path, ".codebun/actions.json");
  await Bun.write(file, '{"actions":{"dev":{"command":"bun run dev"}}}');
  const project = await discoverCommands(root);
  expect(project.commands.map((projectCommand) => projectCommand.id)).toEqual([
    ".codebun/actions.json:dev",
    "package.json:build",
    "pyproject.toml:serve",
    "poe:check",
  ]);
  expect(project.commands[0]?.command).toEqual(["sh", "-c", "bun run dev"]);
  await Bun.write(file, "broken");
  const projectWithInvalidActions = await discoverCommands(root);
  expect(projectWithInvalidActions.error).toStartWith(
    ".codebun/actions.json: ",
  );
  expect(
    projectWithInvalidActions.commands.map(
      (projectCommand) => projectCommand.id,
    ),
  ).toEqual(["package.json:build", "pyproject.toml:serve", "poe:check"]);
});
test("Reports errors in source order with the requested locale and keeps earlier commands", async () => {
  const root = await createProjectRoot();
  await Bun.write(
    join(root.path, ".codebun/actions.json"),
    '{"actions":{"dev":{"command":"bun run dev"}}}',
  );
  await Bun.write(join(root.path, "bun.lock"), "");
  await Bun.write(
    join(root.path, "package.json"),
    '{"packageManager":"deno@2","scripts":{"build":"x"}}',
  );
  await Bun.write(join(root.path, "pyproject.toml"), " ".repeat(1_000_001));

  const project = await discoverCommands(root, "en");
  expect(project.error).toBe(
    "package.json: packageManager: deno\npyproject.toml: File too large.",
  );
  expect(project.commands.map((projectCommand) => projectCommand.id)).toEqual([
    ".codebun/actions.json:dev",
  ]);
});
test("detects lockfiles, Python entry points and named Poe tasks per project", async () => {
  const javascriptRoot = await createProjectRoot(),
    pythonRoot = await createProjectRoot();
  await Bun.write(join(javascriptRoot.path, "bun.lockb"), "");
  await Bun.write(
    join(javascriptRoot.path, "package.json"),
    '{"scripts":{"dev":"bun app.ts"}}',
  );
  await Bun.write(join(pythonRoot.path, "uv.lock"), "");
  await Bun.write(
    join(pythonRoot.path, "pyproject.toml"),
    '[project.scripts]\nserve = "app:main"\n[tool.poe.tasks]\ncheck = "ruff check"\n_private = "echo internal"\n',
  );
  const [javascriptProject, pythonProject] = await Promise.all([
    discoverCommands(javascriptRoot),
    discoverCommands(pythonRoot),
  ]);
  expect(javascriptProject.commands[0]?.command).toEqual(["bun", "run", "dev"]);
  expect(
    pythonProject.commands.map((projectCommand) => projectCommand.command),
  ).toEqual([
    ["uv", "run", "serve"],
    ["uv", "run", "poe", "check"],
  ]);
  expect(javascriptProject.rootId).not.toBe(pythonProject.rootId);
});
test("malformed manifests do not hide valid commands from another manifest or root", async () => {
  const root = await createProjectRoot();
  await Bun.write(join(root.path, "package.json"), "broken");
  await Bun.write(
    join(root.path, "pyproject.toml"),
    '[tool.poetry.scripts]\nserve="app:main"',
  );
  const project = await discoverCommands(root);
  expect(project.error).toContain("package.json");
  expect(project.commands[0]?.command).toEqual(["poetry", "run", "serve"]);
  expect(
    (await discoverCommands({ ...root, available: false })).commands,
  ).toEqual([]);
});
test("uses installed Python virtualenv entry points when no package runner is declared", async () => {
  const root = await createProjectRoot();
  await mkdir(join(root.path, ".venv/bin"), { recursive: true });
  await Bun.write(join(root.path, ".venv/bin/serve"), "");
  await Bun.write(
    join(root.path, "pyproject.toml"),
    '[project.scripts]\nserve="app:main"',
  );
  expect((await discoverCommands(root)).commands[0]?.command).toEqual([
    join(root.path, ".venv/bin/serve"),
  ]);
});
const id = "a".repeat(64);
const roots: RootFolder[] = [
  { id: "app", name: "App", path: "/projects/app", available: true },
  { id: "api", name: "API", path: "/projects/app/api", available: true },
];
test("normalizes Docker and Podman JSON and associates compose containers with the deepest root", () => {
  const docker = parseContainers(
    JSON.stringify({
      ID: id,
      Names: "api",
      State: "running",
      Image: "node",
      Ports: "3000:3000",
      Labels:
        "com.docker.compose.project=app,com.docker.compose.project.working_dir=/projects/app/api",
    }),
    "docker",
    roots,
  );
  expect(docker[0]).toMatchObject({
    id,
    running: true,
    rootId: "api",
    project: "app",
  });
  const podman = parseContainers(
    JSON.stringify([
      {
        Id: id,
        Names: ["worker"],
        State: "exited",
        Image: "python",
        Labels: {
          "io.podman.compose.project.working_dir": "/projects/application",
        },
        Ports: [],
      },
    ]),
    "podman",
    roots,
  );
  expect(podman[0]).toMatchObject({
    running: false,
    name: "worker",
    rootId: undefined,
  });
});
test("container failures are isolated by engine and mutations require an existing exact ID and project", async () => {
  const calls: string[][] = [];
  const inventory = new Containers(
    async (argv) => {
      calls.push(argv);
      if (argv[0] === "podman") throw new Error("connection refused");
      if (argv[1] === "ps")
        return [
          JSON.stringify({
            ID: id,
            Names: "web",
            State: "exited",
            Labels: "com.docker.compose.project.working_dir=/projects/app",
          }),
          JSON.stringify({
            ID: "b".repeat(64),
            Names: "other",
            State: "running",
            Labels: "",
          }),
        ].join("\n");
      return "";
    },
    () => true,
  );
  const listing = await inventory.list(roots);
  expect(listing.containers).toHaveLength(1);
  expect(listing.engines[1]?.error).toBe("connection refused");
  await expect(
    inventory.action(roots, { engine: "docker", id: "--all", action: "stop" }),
  ).rejects.toThrow();
  await expect(
    inventory.action(roots, {
      engine: "docker",
      id,
      action: "start",
      rootId: "api",
    }),
  ).rejects.toThrow();
  await inventory.action(roots, {
    engine: "docker",
    id,
    action: "start",
    rootId: "app",
  });
  expect(calls.filter((argv) => argv[1] === "start")).toEqual([
    ["docker", "start", id],
  ]);
});

test("Associates a project command with its running process in the same folder", () => {
  const command = (name: string, argv: string[]) => ({
    id: `package.json:${name}`,
    name,
    source: "package.json",
    command: argv,
    description: "",
  });
  const project: ProjectCommands = {
    rootId: "app",
    name: "App",
    path: "/projects/app",
    commands: [
      command("dev", ["npm", "run", "dev"]),
      command("build", ["bun", "run", "build"]),
      command("test", ["bun", "run", "test"]),
      command("lint", ["bun", "run", "lint"]),
    ],
  };
  markRunning(project, [
    {
      pid: 10,
      cwd: "/projects/app",
      argv: ["node", "/usr/bin/npm", "run", "dev"],
    },
    { pid: 11, cwd: "/projects/app/", argv: ["bun", "build"] },
    { pid: 12, cwd: "/elsewhere", argv: ["bun", "run", "test"] },
    { pid: 13, cwd: "/projects/app", argv: ["bun", "run", "lint", "--fix"] },
  ]);
  expect(project.commands.map((projectCommand) => projectCommand.pid)).toEqual([
    10,
    11,
    undefined,
    undefined,
  ]);
});
