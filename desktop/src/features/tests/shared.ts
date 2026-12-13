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

export function commandForSingleTest(
  detected: TestCommand,
  file: string | undefined,
  testName: string | undefined,
) {
  const path = file?.trim() ?? "";
  const name = testName?.trim() ?? "";
  if (!name || name.startsWith("-") || /[\r\n]/.test(name))
    throw new Error("Invalid test name");
  if (
    detected.runner !== "cargo" &&
    (!path ||
      path.startsWith("-") ||
      path.startsWith("/") ||
      path.split(/[\\/]/).includes(".."))
  )
    throw new Error("Invalid test file");
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (detected.runner === "cargo") return [...detected.command, name];
  if (detected.runner === "go")
    return [
      ...detected.command,
      path.includes("/") ? "./" + path.slice(0, path.lastIndexOf("/")) + "/..." : "./...",
      "-run",
      "^" + escapedName + "$",
    ];
  if (detected.runner === "pytest") return [...detected.command, `${path}::${name}`];
  if (detected.runner === "script") throw new Error("Unsupported runner");
  const flags =
    detected.runner === "vitest"
      ? ["--run"]
      : detected.runner === "jest"
        ? ["--watch=false"]
        : [];
  return [
    ...detected.command,
    ...(detected.separator ? ["--"] : []),
    ...flags,
    path,
    "-t",
    escapedName,
  ];
}

export function commandFor(
  detected: TestCommand,
  mode: Exclude<TestRunMode, "single">,
  file?: string,
  failed: string[] = [],
  failedNames: string[] = [],
) {
  const files =
    mode === "file"
      ? [file?.trim() ?? ""]
      : mode === "failed"
        ? [...new Set(failed)]
        : [];
  if (
    files.some(
      (path) =>
        !path ||
        path.startsWith("-") ||
        path.startsWith("/") ||
        path.split(/[\\/]/).includes(".."),
    )
  )
    throw new Error("Invalid test file");
  if (mode === "failed" && failedNames.length && detected.runner === "cargo")
    return [...detected.command, "--", "--exact", ...failedNames];
  if (mode === "failed" && failedNames.length && detected.runner === "go")
    return [
      ...detected.command,
      "./...",
      "-run",
      "^(" +
        failedNames
          .map((name) =>
            name.split(" ")[0]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          )
          .join("|") +
        ")$",
    ];
  if (mode === "failed" && !files.length)
    throw new Error("No failed test files");
  if (detected.runner === "cargo")
    return [
      ...detected.command,
      ...files.flatMap((path) => [
        "--test",
        path.split("/").at(-1)!.replace(/\.rs$/, ""),
      ]),
    ];
  if (detected.runner === "go")
    return [
      ...detected.command,
      ...(files.length
        ? [
            ...new Set(
              files.map(
                (path) =>
                  "./" +
                  (path.includes("/")
                    ? path.slice(0, path.lastIndexOf("/"))
                    : ""),
              ),
            ),
          ]
        : ["./..."]),
    ];
  const flags =
    detected.runner === "vitest"
      ? ["--run"]
      : detected.runner === "jest"
        ? ["--watch=false"]
        : [];
  return [
    ...detected.command,
    ...((files.length || flags.length) && detected.separator ? ["--"] : []),
    ...flags,
    ...files,
  ];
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
