import { join } from "node:path";
import { hostMessages } from "./host-i18n";
import type { FeatureService, HostContext } from "../api/host";
import {
  commandFor,
  commandForSingleTest,
  parseResults,
  type Notices,
  type Requests,
  type Runner,
  type TestCommand,
  type TestState,
} from "./shared";

async function detectTestCommand(context: HostContext<Notices>, root: string) {
  const messages = () => hostMessages[context.locale()];
  const hasFile = async (name: string) =>
    (await context.readFile(join(root, name))) !== undefined;
  const lockfileManager = async () => {
    if ((await hasFile("bun.lock")) || (await hasFile("bun.lockb")))
      return "bun";
    if (await hasFile("pnpm-lock.yaml")) return "pnpm";
    if (await hasFile("yarn.lock")) return "yarn";
    return "npm";
  };
  const scriptRunner = (script: string): Runner => {
    if (/\bbun\s+test\b/.test(script)) return "bun";
    if (/\bvitest\b/.test(script)) return "vitest";
    if (/\bjest\b/.test(script)) return "jest";
    return "script";
  };
  const scriptCommand = async (
    script: string,
    declaredManager: unknown,
  ): Promise<TestCommand> => {
    const runner = scriptRunner(script);
    const manager =
      typeof declaredManager === "string"
        ? declaredManager.split("@")[0]!
        : await lockfileManager();
    if (!["bun", "npm", "pnpm", "yarn"].includes(manager))
      throw new Error(messages().unknownManager);
    return {
      runner,
      command: [manager, "run", "test"],
      separator: manager === "npm",
    };
  };
  const detect = async (): Promise<TestCommand | undefined> => {
    const manifestText = await context.readFile(join(root, "package.json"));
    if (manifestText) {
      const packageJson = JSON.parse(manifestText);
      const script = packageJson.scripts?.test;
      if (typeof script === "string" && !script.includes("no test specified"))
        return scriptCommand(script, packageJson.packageManager);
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
    if (await hasFile("Cargo.toml"))
      return { runner: "cargo", command: ["cargo", "test"] };
    if (await hasFile("go.mod"))
      return { runner: "go", command: ["go", "test"] };
    for (const name of [
      "pytest.ini",
      "pyproject.toml",
      "setup.cfg",
      "conftest.py",
    ])
      if (await hasFile(name))
        return { runner: "pytest", command: ["python", "-m", "pytest", "-v"] };
    if (await hasFile("bunfig.toml"))
      return { runner: "bun", command: ["bun", "test"] };
  };
  return detect();
}

const hiddenAgentMarkers = { CLAUDECODE: "", REPL_ID: "", AGENT: "" };

const service: FeatureService<Requests, Notices> = (context) => {
  const messages = () => hostMessages[context.locale()];
  const testRoot = (rootId?: string) => {
    if (rootId === undefined) return context.root();
    const folder = context.workspace().folders.find((folder) => folder.id === rootId);
    if (!folder?.available) throw new Error(messages().projectUnavailable);
    return folder.path;
  };
  const buildCommand = (
    detected: TestCommand,
    { mode, file, testName }: Requests["run"]["input"],
  ) => {
    if (mode === "single") {
      try {
        return commandForSingleTest(detected, file, testName);
      } catch {
        throw new Error(messages().chooseTestFile);
      }
    }
    const failedCases =
      state.result?.cases.filter((testCase) => testCase.status === "failed") ??
      [];
    const failedFiles = failedCases.flatMap((testCase) =>
      testCase.file ? [testCase.file] : [],
    );
    const rerunnableNames = failedCases
      .filter((testCase) => testCase.rerunnable !== false)
      .map((testCase) => testCase.name);
    try {
      return commandFor(detected, mode, file, failedFiles, rerunnableNames);
    } catch {
      throw new Error(messages().chooseTestFile);
    }
  };
  let lastRoot: string | undefined;
  let state: TestState = { running: false };
  let preparing = false;
  return {
    handlers: {
      state: async () => {
        const root = context.root();
        if (state.running || preparing || lastRoot === root) return state;
        return { detected: await detectTestCommand(context, root), running: false };
      },
      run: async (request) => {
        const { mode } = request;
        if (!["all", "file", "failed", "single"].includes(mode))
          throw new Error(messages().chooseTests);
        if (preparing || state.running) throw new Error(messages().alreadyRunning);
        const root = testRoot(request.rootId);
        preparing = true;
        let detected: TestCommand | undefined;
        try {
          detected = await detectTestCommand(context, root);
        } finally {
          preparing = false;
        }
        if (!detected) throw new Error(messages().noTestCommand);
        if (lastRoot !== root) state = { detected, running: false };
        lastRoot = root;
        const command = buildCommand(detected, request);
        state = { ...state, detected, running: true };
        context.emit("state", state);
        const release = context.keepAlive();
        try {
          const result = await context.exec(command, {
            cwd: root,
            timeoutMs: 5 * 60_000,
            env: { CI: "1", NO_COLOR: "1", FORCE_COLOR: "0", ...hiddenAgentMarkers },
          });
          const output =
            result.stdout + (result.stderr ? "\n" + result.stderr : "");
          const cases = parseResults(output);
          if (
            result.code &&
            !cases.some((testCase) => testCase.status === "failed")
          )
            cases.push({
              name: command.join(" "),
              status: "failed",
              rerunnable: false,
            });
          state = {
            ...state,
            result: { command, code: result.code, output, cases },
            running: false,
          };
          return state;
        } finally {
          state = { ...state, running: false };
          context.emit("state", state);
          release();
        }
      },
    },
  };
};
export default service;
