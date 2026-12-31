export type Runner =
  "bun" | "vitest" | "jest" | "pytest" | "cargo" | "go" | "script";
export interface TestCommand {
  runner: Runner;
  command: string[];
  separator?: boolean;
}
export interface TestCase {
  name: string;
  status: "passed" | "failed";
  file?: string;
  rerunnable?: boolean;
}
export interface TestRun {
  command: string[];
  code: number;
  output: string;
  cases: TestCase[];
}
export type TestRunMode = "all" | "file" | "failed" | "single";
export interface TestState {
  detected?: TestCommand;
  running: boolean;
  result?: TestRun;
}
export interface Requests {
  state: { input: void; output: TestState };
  run: {
    input: { mode: TestRunMode; rootId?: string; file?: string; testName?: string };
    output: TestState;
  };
}
export interface Notices {
  state: TestState;
}

const isUnsafeTestPath = (path: string) =>
  !path ||
  path.startsWith("-") ||
  path.startsWith("/") ||
  path.split(/[\\/]/).includes("..");

const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const runnerFlags: Partial<Record<Runner, string[]>> = {
  vitest: ["--run"],
  jest: ["--watch=false"],
};

const directoryOf = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

function singleGoTest({ command }: TestCommand, path: string, escapedName: string) {
  const directory = directoryOf(path);
  const packages = path.includes("/") ? "./" + directory + "/..." : "./...";
  return [...command, packages, "-run", "^" + escapedName + "$"];
}

export function commandForSingleTest(
  detected: TestCommand,
  file: string | undefined,
  testName: string | undefined,
) {
  const path = file?.trim() ?? "";
  const name = testName?.trim() ?? "";
  if (!name || name.startsWith("-") || /[\r\n]/.test(name))
    throw new Error("Invalid test name");
  if (detected.runner !== "cargo" && isUnsafeTestPath(path))
    throw new Error("Invalid test file");
  return singleRunnerCommand(detected, path, name);
}

function singleRunnerCommand(detected: TestCommand, path: string, name: string) {
  const escapedName = escapePattern(name);
  switch (detected.runner) {
    case "cargo":
      return [...detected.command, name];
    case "go":
      return singleGoTest(detected, path, escapedName);
    case "pytest":
      return [...detected.command, `${path}::${name}`];
    case "script":
      throw new Error("Unsupported runner");
    default:
      return [
        ...detected.command,
        ...(detected.separator ? ["--"] : []),
        ...(runnerFlags[detected.runner] ?? []),
        path,
        "-t",
        escapedName,
      ];
  }
}

export interface FailedTests {
  files?: string[];
  names?: string[];
}

type SuiteMode = Exclude<TestRunMode, "single">;

function selectTestFiles(mode: SuiteMode, file: string | undefined, failedFiles: string[]) {
  if (mode === "file") return [file?.trim() ?? ""];
  if (mode === "failed") return [...new Set(failedFiles)];
  return [];
}

function rerunByName({ runner, command }: TestCommand, names: string[]) {
  if (!names.length) return;
  if (runner === "cargo") return [...command, "--", "--exact", ...names];
  if (runner !== "go") return;
  const patterns = names.map((name) => escapePattern(name.split(" ")[0]!));
  return [...command, "./...", "-run", "^(" + patterns.join("|") + ")$"];
}

function cargoFileCommand({ command }: TestCommand, files: string[]) {
  return [
    ...command,
    ...files.flatMap((path) => [
      "--test",
      path.split("/").at(-1)!.replace(/\.rs$/, ""),
    ]),
  ];
}

function goFileCommand({ command }: TestCommand, files: string[]) {
  const packages = files.map((path) => "./" + directoryOf(path));
  return [...command, ...(files.length ? [...new Set(packages)] : ["./..."])];
}

function suiteCommand(detected: TestCommand, files: string[]) {
  if (detected.runner === "cargo") return cargoFileCommand(detected, files);
  if (detected.runner === "go") return goFileCommand(detected, files);
  const flags = runnerFlags[detected.runner] ?? [];
  const hasArguments = files.length > 0 || flags.length > 0;
  return [
    ...detected.command,
    ...(hasArguments && detected.separator ? ["--"] : []),
    ...flags,
    ...files,
  ];
}

export function commandFor(
  detected: TestCommand,
  mode: SuiteMode,
  file?: string,
  failed: FailedTests = {},
) {
  const files = selectTestFiles(mode, file, failed.files ?? []);
  if (files.some(isUnsafeTestPath)) throw new Error("Invalid test file");
  if (mode === "failed") {
    const rerun = rerunByName(detected, failed.names ?? []);
    if (rerun) return rerun;
    if (!files.length) throw new Error("No failed test files");
  }
  return suiteCommand(detected, files);
}

export function parseResults(rawOutput: string): TestCase[] {
  const text = rawOutput.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
  const cases: TestCase[] = [];
  let file: string | undefined;
  for (const line of text.split("\n")) {
    const heading = line.match(
      /^\s*(?:PASS|FAIL|❯|✓|×)?\s*((?:\.?\.?\/)?[^\s:]+\.(?:test|spec)\.[cm]?[jt]sx?|[^\s:]+_test\.go|tests?\/[^\s:]+\.(?:py|rs))(?::|\s|$)/,
    );
    if (heading) file = heading[1];
    const pytestFailure = line.match(/^FAILED\s+([^\s:]+)(::\S+)?/);
    if (pytestFailure) {
      cases.push({
        name: pytestFailure[1]! + (pytestFailure[2] ?? ""),
        file: pytestFailure[1],
        status: "failed",
      });
      continue;
    }
    const runnerLine = line.match(
      /^\s*(?:\((pass|fail)\)|([✓✔✗×]|❯)|--- (PASS|FAIL):|test\s+(.+?)\s+\.\.\.\s+(ok|FAILED))\s*(.*)/,
    );
    if (runnerLine) {
      const failed =
        runnerLine[1] === "fail" ||
        /[✗×❯]/.test(runnerLine[2] ?? "") ||
        runnerLine[3] === "FAIL" ||
        runnerLine[5] === "FAILED";
      cases.push({
        name: (runnerLine[4] ?? runnerLine[6] ?? line).trim(),
        file,
        status: failed ? "failed" : "passed",
      });
    } else if (/^FAIL\s+\S+\.(?:[cm]?[jt]sx?|py|rs)(?:\s|$)/.test(line)) {
      cases.push({
        name: line.trim(),
        file: line.match(/^FAIL\s+(\S+)/)?.[1],
        status: "failed",
      });
    }
  }
  return cases;
}
