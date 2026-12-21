import { expect, test } from "bun:test";
import { runControlOperation } from "../../src/adapters/mcp/control-operations";
import { defaultExecutionSettings } from "../../src/domain/execution-settings";
import { t } from "../../src/i18n/core";
import { attachExecutionPolicy } from "../src/host/execution/policy";
import {
  machineMentionSources,
  machineMentionText,
} from "../src/host/workspace/mentions";
import {
  openWorkspace,
  remoteMachines,
  attachExecutionPolicy as attachFixture,
} from "./execution-workspace.fixture";

test("machine references distinguish equal names without exposing connection details in chat", () => {
  const machines = remoteMachines().map(({ id }) => ({
    id,
    name: "Staging",
    kind: "ssh" as const,
    address: "dev@" + id,
  }));
  const sources = machineMentionSources(machines);
  expect(sources.map((source) => source.title)).toEqual([
    "Staging",
    "Staging",
  ]);
  expect(sources[0].detail).not.toBe(sources[1].detail);
  const policy = { ...defaultExecutionSettings, remoteTargets: ["runner"] };
  const reference = machineMentionText(machines[1], policy);
  expect(reference).toContain('"machine_id":"runner"');
  expect(reference).toContain("spawn_agent");
  expect(reference).not.toContain("dev@");
  expect(reference).toContain("Internet and Credentials permissions");
  expect(reference).not.toContain("machine_id and directory");
  expect(
    machineMentionText(machines[1], {
      ...policy,
      internet: true,
      credentials: true,
    }),
  ).toContain("machine_id and directory");
  expect(
    machineMentionText(machines[1], {
      ...policy,
      mode: "isolated",
      internet: true,
      credentials: true,
    }),
  ).not.toContain("machine_id and directory");
  const disabled = machineMentionText(machines[0], policy);
  expect(disabled).toContain('"enabled":false');
  expect(disabled).not.toContain("assignment");
  expect(reference).toContain('"assignment":"automatic"');
  expect(
    machineMentionText(machines[1], { ...policy, onDemandTargets: ["runner"] }),
  ).toContain('"assignment":"on_request"');
});

test("a hybrid delegate runs on the requested machine and rejects a disabled machine", async () => {
  const { host, configure, targets, shutdown } = await openWorkspace();
  const { core } = host;
  const request = (machine_id: string) =>
    runControlOperation(core, core.main.id, "spawn_agent", {
      prompt: "Run the checks",
      engine: "claude",
      machine_id,
    });
  try {
    configure("project", {
      mode: "auto",
      remoteTargets: ["builder", "runner"],
    });
    const task = (await request("runner")) as { id: string };
    const finished = await core.waitTask(core.main.id, task.id);
    expect(finished).toMatchObject({
      state: "completed",
      executionTarget: "runner",
      machineName: "Runner",
    });
    configure("project", { mode: "auto", remoteTargets: ["builder"] });
    await expect(request("runner")).rejects.toThrow(
      t("execution.remoteRequired"),
    );
    expect(targets).toEqual(["runner"]);
    await expect(
      Promise.resolve(
        host.handlers.mentionRead({ kind: "machine", id: "gone/invalid" }),
      ),
    ).rejects.toThrow(t("mentions.machineGone"));
  } finally {
    await shutdown();
  }
});

test("a requested machine disappearing during preflight cannot redirect the task", async () => {
  const { host, configure, shutdown, native } = await openWorkspace();
  try {
    configure("project", {
      mode: "auto",
      remoteTargets: ["builder", "runner"],
    });
    const targets: string[] = [];
    let available = true;
    attachExecutionPolicy(
      host.core,
      host.plugins,
      async (target) => {
        targets.push(target);
        return { text: "unexpected" };
      },
      () =>
        remoteMachines().filter(
          (machine) => available || machine.id !== "runner",
        ),
    );
    host.core.canStartTask = () => {
      available = false;
      return true;
    };
    const task = await host.core.spawn(host.core.main.id, {
      prompt: "Run on Runner",
      engine: "claude",
      machineId: "runner",
    });
    const finished = await host.core.waitTask(host.core.main.id, task.id);
    expect(finished.state).toBe("failed");
    expect(targets).toEqual([]);
    expect(native.claude.sessions).toHaveLength(0);
  } finally {
    await shutdown();
  }
});

test("the dedicated principal can direct a delegate to a different enabled machine", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
    });
    const targets: string[] = [];
    attachFixture(host.core, host.plugins, async (target, job) => {
      targets.push(target);
      const nonce = /Envelope: \{"codebun":"([a-f0-9-]+)"/.exec(
        job.prompt,
      )?.[1];
      if (!nonce || job.prompt.includes("Delegate reports"))
        return { text: "done" };
      const assignment = {
        task: "quick",
        prompt: "check",
        machine_id: "runner",
      };
      return {
        text: JSON.stringify({
          codebun: nonce,
          request: { action: "delegate", tasks: [assignment] },
        }),
      };
    });
    await host.core.send("Run the check on Runner");
    expect(targets).toEqual(["builder", "runner", "builder"]);
  } finally {
    await shutdown();
  }
});
