import { dirname, relative, resolve, sep } from "node:path";
import { readFileSync } from "node:fs";
import ts from "typescript";

const suites = ["tests", "desktop/tests", "desktop/src"];
const sources = ["src", "desktop/src", "tests", "desktop/tests", "scripts"];
const guards = [
  "tests/clean-code-guards.test.ts",
  "tests/legacy-guards.test.ts",
];
const sourceGlob = new Bun.Glob("**/*.{ts,tsx}");
const isTest = (path: string) => /\.test\.tsx?$/.test(path);
const projectPath = (path: string) =>
  relative(process.cwd(), resolve(path)).split(sep).join("/");

function sourcePaths() {
  const paths = new Set<string>();
  for (const directory of sources)
    for (const path of sourceGlob.scanSync({ cwd: directory }))
      paths.add(projectPath(resolve(directory, path)));
  return paths;
}

function resolveSource(
  importer: string,
  reference: string,
  paths: Set<string>,
) {
  const base = projectPath(resolve(dirname(importer), reference)).replace(
    /\.jsx?$/,
    "",
  );
  return [
    base,
    base + ".ts",
    base + ".tsx",
    base + "/index.ts",
    base + "/index.tsx",
  ].find((path) => paths.has(path));
}

function dependents(paths: Set<string>) {
  const consumers = new Map<string, Set<string>>();
  for (const path of paths) {
    const imports = ts.preProcessFile(
      readFileSync(path, "utf8"),
      true,
      true,
    ).importedFiles;
    for (const { fileName } of imports) {
      if (!fileName.startsWith(".")) continue;
      const dependency = resolveSource(path, fileName, paths);
      if (!dependency) continue;
      const callers = consumers.get(dependency) ?? new Set();
      callers.add(path);
      consumers.set(dependency, callers);
    }
  }
  return consumers;
}

export function affectedTests(files: string[]) {
  const paths = sourcePaths();
  const changes = files.map(projectPath);
  if (
    !changes.length ||
    changes.some((path) => !paths.has(path) || path.endsWith(".d.ts"))
  )
    return [];
  const consumers = dependents(paths);
  const selected = new Set(guards);
  for (const change of changes) {
    const reachable = new Set([change]);
    for (const dependency of reachable)
      for (const caller of consumers.get(dependency) ?? [])
        reachable.add(caller);
    const matches = [...reachable].filter(
      (path) =>
        isTest(path) &&
        suites.some((directory) => path.startsWith(directory + "/")),
    );
    if (!matches.length) return [];
    for (const path of matches) selected.add(path);
  }
  return [...selected].sort();
}

if (import.meta.main) {
  const selected = affectedTests(process.argv.slice(2));
  console.log(
    selected.length
      ? `Selected ${selected.length} test files`
      : "Running the full suite",
  );
  const tests = Bun.spawn(
    [process.execPath, "test", ...selected.map((path) => "./" + path)],
    {
      stdout: "inherit",
      stderr: "inherit",
      stdin: "inherit",
    },
  );
  process.exitCode = await tests.exited;
}
