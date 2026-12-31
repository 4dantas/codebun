import { expect, mock, test } from "bun:test";
import type { HostContext } from "../src/features/api/host";
import createTestService from "../src/features/tests/host";
import type { Notices } from "../src/features/tests/shared";

type RunnerContext = HostContext<Notices>;

const manifest = JSON.stringify({
  packageManager: "bun@1.4.3",
  scripts: { test: "bun test" },
});
const successfulExecution = { code: 0, stdout: "(pass) totals", stderr: "" };
const handoffProbes = 32;

async function createTestRunner() {
  const exec = mock<RunnerContext["exec"]>(async () => successfulExecution);
  const readFile = mock<RunnerContext["readFile"]>(async (path) =>
    path.endsWith("/package.json") ? manifest : undefined,
  );
  const context: Partial<RunnerContext> = {
    root: () => "/project",
    locale: () => "en",
    keepAlive: () => () => {},
    emit: () => {},
    readFile,
    exec,
  };
  const { handlers } = await createTestService(context as RunnerContext);
  return { handlers, readFile, exec };
}

test("only one request executes across the handoff from preparation to running", async () => {
  const manifestRead = Promise.withResolvers<string>();
  const execution = Promise.withResolvers<typeof successfulExecution>();
  const { handlers, readFile, exec } = await createTestRunner();
  readFile.mockImplementationOnce(() => manifestRead.promise);
  exec.mockImplementation(() => execution.promise);

  const firstRun = handlers.run({ mode: "all" });
  manifestRead.resolve(manifest);
  const competingRuns: Promise<unknown>[] = [];
  for (let probe = 0; probe < handoffProbes; probe++) {
    competingRuns.push(
      Promise.resolve(handlers.run({ mode: "all" })).catch((error: unknown) => error),
    );
    await Promise.resolve();
  }

  const stateWhileRunning = await handlers.state();
  execution.resolve(successfulExecution);
  const completed = await firstRun;
  const rejectedRuns = await Promise.all(competingRuns);

  expect(exec).toHaveBeenCalledTimes(1);
  expect(stateWhileRunning.running).toBe(true);
  expect(rejectedRuns).toEqual(
    Array.from({ length: handoffProbes }, () => new Error("Tests are already running.")),
  );
  expect(completed.result?.output).toBe(successfulExecution.stdout);
  expect(completed.running).toBe(false);
});

test("a failed command lookup releases preparation for the next request", async () => {
  const manifestRead = Promise.withResolvers<string>();
  const { handlers, readFile, exec } = await createTestRunner();
  readFile.mockImplementationOnce(() => manifestRead.promise);

  const failedRun = handlers.run({ mode: "all" });
  await expect(handlers.run({ mode: "all" })).rejects.toThrow("Tests are already running.");
  manifestRead.reject(new Error("Cannot read package.json"));
  await expect(failedRun).rejects.toThrow("Cannot read package.json");

  expect(exec).not.toHaveBeenCalled();
  expect((await handlers.run({ mode: "all" })).result?.code).toBe(0);
  expect(exec).toHaveBeenCalledTimes(1);
});

test("an invalid file request releases preparation for the next request", async () => {
  const { handlers, exec } = await createTestRunner();

  await expect(handlers.run({ mode: "file", file: "../outside.test.ts" })).rejects.toThrow(
    "Choose a test file inside the project.",
  );
  expect(exec).not.toHaveBeenCalled();
  expect((await handlers.run({ mode: "all" })).result?.code).toBe(0);
  expect(exec).toHaveBeenCalledTimes(1);
});

test("an execution error releases the runner for the next request", async () => {
  const executionStarted = Promise.withResolvers<void>();
  const execution = Promise.withResolvers<typeof successfulExecution>();
  const { handlers, exec } = await createTestRunner();
  exec.mockImplementationOnce(() => {
    executionStarted.resolve();
    return execution.promise;
  });

  const failedRun = handlers.run({ mode: "all" });
  await executionStarted.promise;
  await expect(handlers.run({ mode: "all" })).rejects.toThrow("Tests are already running.");
  execution.reject(new Error("Cannot run tests"));
  await expect(failedRun).rejects.toThrow("Cannot run tests");

  expect((await handlers.state()).running).toBe(false);
  expect((await handlers.run({ mode: "all" })).result?.code).toBe(0);
  expect(exec).toHaveBeenCalledTimes(2);
});
