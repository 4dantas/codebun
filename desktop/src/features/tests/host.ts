import { hostMessages } from "./host-i18n";
import type { FeatureService, HostContext } from "../api/host";
import { detectTestCommand } from "./detect-test-command";
import {
  commandFor,
  commandForSingleTest,
  parseResults,
  type Notices,
  type Requests,
  type TestCase,
  type TestCommand,
  type TestState,
} from "./shared";

const hiddenAgentMarkers = { CLAUDECODE: "", REPL_ID: "", AGENT: "" };
const testTimeoutMs = 5 * 60_000;

type RunRequest = Requests["run"]["input"];

interface TestSession {
  context: HostContext<Notices>;
  lastRoot?: string;
  state: TestState;
  isPreparing: boolean;
}

const messagesOf = ({ context }: TestSession) => hostMessages[context.locale()];

function testRoot(session: TestSession, rootId?: string) {
  if (rootId === undefined) return session.context.root();
  const folder = session.context.workspace().folders.find((folder) => folder.id === rootId);
  if (!folder?.available) throw new Error(messagesOf(session).projectUnavailable);
  return folder.path;
}

function failedTestsOf({ state }: TestSession) {
  const failedCases =
    state.result?.cases.filter((testCase) => testCase.status === "failed") ?? [];
  return {
    files: failedCases.flatMap((testCase) => (testCase.file ? [testCase.file] : [])),
    names: failedCases
      .filter((testCase) => testCase.rerunnable !== false)
      .map((testCase) => testCase.name),
  };
}

function buildCommand(session: TestSession, detected: TestCommand, { mode, file, testName }: RunRequest) {
  try {
    if (mode === "single") return commandForSingleTest(detected, file, testName);
    return commandFor(detected, mode, file, failedTestsOf(session));
  } catch {
    throw new Error(messagesOf(session).chooseTestFile);
  }
}

function withUnexplainedFailure(cases: TestCase[], code: number, command: string[]) {
  if (code && !cases.some((testCase) => testCase.status === "failed"))
    cases.push({ name: command.join(" "), status: "failed", rerunnable: false });
  return cases;
}

async function executeTests({ context }: TestSession, command: string[], root: string) {
  const result = await context.exec(command, {
    cwd: root,
    timeoutMs: testTimeoutMs,
    env: { CI: "1", NO_COLOR: "1", FORCE_COLOR: "0", ...hiddenAgentMarkers },
  });
  const output = result.stdout + (result.stderr ? "\n" + result.stderr : "");
  const cases = withUnexplainedFailure(parseResults(output), result.code, command);
  return { command, code: result.code, output, cases };
}

async function prepareRun(session: TestSession, request: RunRequest) {
  const { mode } = request;
  if (!["all", "file", "failed", "single"].includes(mode))
    throw new Error(messagesOf(session).chooseTests);
  if (session.isPreparing || session.state.running)
    throw new Error(messagesOf(session).alreadyRunning);
  const root = testRoot(session, request.rootId);
  session.isPreparing = true;
  try {
    const detected = await detectTestCommand(session.context, root);
    if (!detected) throw new Error(messagesOf(session).noTestCommand);
    if (session.lastRoot !== root) session.state = { detected, running: false };
    session.lastRoot = root;
    const command = buildCommand(session, detected, request);
    session.state = { ...session.state, detected, running: true };
    return { root, command };
  } finally {
    session.isPreparing = false;
  }
}

async function runTests(session: TestSession, request: RunRequest) {
  const { root, command } = await prepareRun(session, request);
  const { context } = session;
  context.emit("state", session.state);
  const release = context.keepAlive();
  try {
    const result = await executeTests(session, command, root);
    session.state = { ...session.state, result, running: false };
    return session.state;
  } finally {
    session.state = { ...session.state, running: false };
    context.emit("state", session.state);
    release();
  }
}

async function readState({ context, state, isPreparing, lastRoot }: TestSession) {
  const root = context.root();
  if (state.running || isPreparing || lastRoot === root) return state;
  return { detected: await detectTestCommand(context, root), running: false };
}

const service: FeatureService<Requests, Notices> = (context) => {
  const session: TestSession = { context, state: { running: false }, isPreparing: false };
  return {
    handlers: {
      state: () => readState(session),
      run: (request) => runTests(session, request),
    },
  };
};
export default service;
