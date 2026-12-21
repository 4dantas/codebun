import { t } from "../../src/i18n/core";
import { expect, test } from "bun:test";
import type { LocalExecutorReport } from "../src/contracts/local-executor";
import {
  dismissFailedInstallation,
  environmentInstallations,
  trackInstallation,
  watchInstallations,
} from "../src/host/execution/installations";

function startInstallation(target: string) {
  const { promise, resolve, reject } = Promise.withResolvers<LocalExecutorReport & { detail?: string }>();
  const seen: unknown[] = [];
  const announced: boolean[] = [];
  const stopWatching = watchInstallations(() =>
    seen.push(environmentInstallations().find((entry) => entry.target === target)),
  );
  const finished = trackInstallation({
    target,
    engines: ["claude"],
    first: { stage: "image" },
    install: async (reportStage) => {
      reportStage({ stage: "test", engine: "claude" });
      return promise;
    },
    isComplete: ({ status }) => status === "ready",
    announce: (isComplete) => announced.push(isComplete),
  }).finally(stopWatching);
  return { finished, resolve, reject, seen, announced };
}

test("an installation stays visible until it finishes and cannot start twice", async () => {
  const { finished, resolve, seen, announced } = startInstallation("first");
  expect(seen).toMatchObject([
    { engines: ["claude"], stage: "image" },
    { stage: "test", engine: "claude" },
  ]);
  const repeated = startInstallation("first");
  await expect(repeated.finished).rejects.toThrow(t("execution.installRunning"));
  expect(repeated.announced).toEqual([]);
  resolve({ status: "ready" });
  expect((await finished).status).toBe("ready");
  expect(announced).toEqual([true]);
  expect(environmentInstallations().some(({ target }) => target === "first")).toBe(false);
});

test("a failed installation keeps its reason and can be tried again", async () => {
  const first = startInstallation("second");
  first.resolve({ status: "testFailed", failedEngine: "claude" });
  await first.finished;
  const read = () => environmentInstallations().find(({ target }) => target === "second");
  expect(read()?.failure).toEqual({ status: "testFailed", failedEngine: "claude" });
  const second = startInstallation("second");
  expect(read()?.failure).toBeUndefined();
  second.reject(new Error("offline"));
  await expect(second.finished).rejects.toThrow("offline");
  expect(read()?.failure?.status).toBe("error");
  expect([...first.announced, ...second.announced]).toEqual([false, false]);
});

test("every window sees the installation, and a window closed meanwhile does not turn success into failure", async () => {
  const seenElsewhere: boolean[] = [];
  const isListed = () => environmentInstallations().some(({ target }) => target === "third");
  const stopWatching = watchInstallations(() => seenElsewhere.push(isListed()));
  const finished = trackInstallation({
    target: "third",
    engines: [],
    first: { stage: "image" },
    install: async () => ({ status: "ready" }),
    isComplete: ({ status }) => status === "ready",
    announce: () => {
      throw new Error("window closed");
    },
  });
  await expect(finished).rejects.toThrow("window closed");
  stopWatching();
  expect(seenElsewhere).toEqual([true, false]);
  expect(isListed()).toBe(false);
});

test("a failure is dismissed only once what failed is resolved, never while it runs", async () => {
  const read = () => environmentInstallations().find(({ target }) => target === "fourth");
  const first = startInstallation("fourth");
  dismissFailedInstallation("fourth", () => true);
  expect(read()?.stage).toBe("test");
  first.resolve({ status: "installFailed", failedEngine: "claude", detail: "npm: not found" });
  await first.finished;
  expect(read()?.failure).toEqual({ status: "installFailed", failedEngine: "claude", detail: "npm: not found" });
  dismissFailedInstallation("fourth", ({ failure }) => failure?.failedEngine === "codex");
  expect(read()).toBeDefined();
  let changes = 0;
  const stopWatching = watchInstallations(() => changes++);
  dismissFailedInstallation("fourth", ({ failure }) => failure?.failedEngine === "claude");
  stopWatching();
  expect(read()).toBeUndefined();
  expect(changes).toBe(1);
});
