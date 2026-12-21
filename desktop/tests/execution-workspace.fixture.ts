import { join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { fakeAdapters, fixture } from "../../tests/helpers";
import { saveExecutionSettings } from "../../src/application/execution-settings";
import type {
  ExecutionScope,
  ExecutionSettings,
} from "../../src/domain/execution-settings";
import { Host } from "../src/host/host";
import type { ExecutionJob } from "../src/host/execution/job";
import { attachExecutionPolicy as attachPolicy } from "../src/host/execution/policy";

export const remoteMachines = () => [
  { id: "builder", name: "Build" },
  { id: "runner", name: "Runner" },
];

export function attachExecutionPolicy(
  ...[core, plugins, dispatch]: Parameters<typeof attachPolicy>
) {
  attachPolicy(core, plugins, dispatch, remoteMachines);
}

export async function openWorkspace({ hasRepository = true } = {}) {
  const harness = await fixture();
  const workspace = hasRepository
    ? harness.repo
    : join(harness.directory, "project");
  if (!hasRepository) await mkdir(workspace);
  const native = fakeAdapters();
  const host = new Host({
    version: "test",
    invocation: {
      command: process.execPath,
      args: [resolve(import.meta.dir, "../../src/cli.ts")],
    },
    workspace,
    native,
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    emit() {},
  });
  await host.start();
  host.handlers.pluginConnect({ id: "codex" });
  host.handlers.pluginConnect({ id: "claude" });
  host.core.setReviewDeliveries(false);
  const jobs: ExecutionJob[] = [];
  const targets: string[] = [];
  attachExecutionPolicy(host.core, host.plugins, async (target, job) => {
    targets.push(target);
    jobs.push(job);
    if (job.prompt.includes("Create project file") && jobs.length === 1)
      return {
        text: "Created",
        patch:
          "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n",
      };
    return { text: "Isolated reply" };
  });
  function configure(scope: ExecutionScope, settings: ExecutionSettings) {
    const snapshot = host.snapshot().execution!;
    const { projectId, spaceId, conversationId } = snapshot;
    if (settings.mode === "auto" || settings.mode === "isolated") {
      saveExecutionSettings(
        host.core.store,
        { ...snapshot, machines: remoteMachines() },
        {
          scope,
          projectId,
          spaceId,
          conversationId,
          settings: { remoteTargets: ["builder"], ...settings },
        },
      );
      host.core.notify();
      return;
    }
    host.handlers.setExecutionSettings({
      scope,
      settings,
      projectId,
      spaceId,
      conversationId,
    });
  }
  async function shutdown() {
    await host.shutdown();
    await harness.cleanup();
  }
  return { host, native, configure, jobs, targets, shutdown, workspace };
}
