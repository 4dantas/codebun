import { expect, test } from "bun:test";
import { runControlOperation } from "../../src/adapters/mcp/control-operations";
import {
  defaultExecutionSettings,
  type MachineHealth,
} from "../../src/domain/execution-settings";
import type { Task } from "../../src/domain/types";
import { t } from "../../src/i18n/core";
import { createMachineInventory } from "../src/host/composition/machine-inventory";
import {
  freeRemotes,
  hasExecutionSlot,
  reachableRemotes,
  selectDelegateTarget,
} from "../src/host/execution/placement";
import { attachExecutionPolicy as attachPolicy } from "../src/host/execution/policy";
import {
  attachExecutionPolicy,
  openWorkspace,
} from "./execution-workspace.fixture";

const online: MachineHealth = {
  status: "online",
  checkedAt: Date.now(),
  latencyMs: 10,
  cpus: 8,
  tools: ["git"],
  browser: false,
};
const machines = [
  { id: "plain", name: "Plain", health: online },
  {
    id: "gpu",
    name: "Gpu",
    address: "user@gpu.internal",
    health: { ...online, load: 0.9, tools: ["git", "nvidia-smi"] },
  },
];
const hybrid = {
  ...defaultExecutionSettings,
  isolateDelegates: true,
  remoteTargets: ["plain", "gpu"],
};
const task = (requirements?: Task["requirements"]) =>
  ({ id: "queued", state: "queued", engine: "codex", requirements }) as Task;

test("placement follows the tools and browser a task requires", () => {
  expect(selectDelegateTarget(task(), hybrid, machines, [])).toBe("plain");
  expect(
    selectDelegateTarget(task({ tools: ["nvidia-smi"] }), hybrid, machines, []),
  ).toBe("gpu");
  const unmet = task({ browser: true });
  expect(hasExecutionSlot(unmet, hybrid, machines, [])).toBeTrue();
  expect(() => selectDelegateTarget(unmet, hybrid, machines, [])).toThrow();
  expect(unmet.infrastructureFailure).toBeTrue();
});

test("an on-demand machine takes only the work directed to it", () => {
  const onDemand = { ...hybrid, onDemandTargets: ["plain"] };
  expect(selectDelegateTarget(task(), onDemand, machines, [])).toBe("gpu");
  const directed = { ...task(), requestedMachineId: "plain", executionTarget: "plain" } as Task;
  expect(selectDelegateTarget(directed, onDemand, machines, [])).toBe("plain");
  expect(freeRemotes(directed, onDemand, machines, [])).toEqual(["plain", "gpu"]);
  expect(freeRemotes(task(), onDemand, machines, [])).toEqual(["gpu"]);
  const reviewed = { id: "reviewed", state: "completed" as const, executionTarget: "plain" };
  const review = { ...task(), isolated: true, review: { reviewTarget: "reviewed" } } as Task;
  expect(freeRemotes(review, onDemand, machines, [reviewed])).toEqual(["gpu", "plain"]);
  expect(freeRemotes(review, onDemand, machines, [])).toEqual(["gpu"]);
  const everyOnDemand = { ...hybrid, onDemandTargets: ["plain", "gpu"] };
  expect(reachableRemotes(task(), everyOnDemand, machines)).toEqual([]);
  expect(selectDelegateTarget(task(), everyOnDemand, machines, [])).toBeUndefined();
  expect(reachableRemotes(task(), { ...everyOnDemand, mode: "isolated" }, machines)).toEqual(["plain", "gpu"]);
});

test("a hybrid task stays on this computer only when it offers the required tools", () => {
  const shared = { ...hybrid, isolateDelegates: false };
  const busy = [
    { id: "other", state: "running" as const, executionTarget: "local" },
  ];
  expect(
    selectDelegateTarget(task({ tools: ["sh"] }), shared, [], busy),
  ).toBeUndefined();
  expect(
    selectDelegateTarget(
      task({ tools: ["nvidia-smi"] }),
      shared,
      machines,
      busy,
    ),
  ).toBe("gpu");
});

test("the machine list tells the agent which machines wait for a request", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "auto",
      remoteTargets: ["builder", "runner"],
      onDemandTargets: ["runner"],
    });
    host.core.machines = createMachineInventory(host.core, () => [
      { id: "builder", name: "Build", health: online },
      { id: "runner", name: "Runner", health: online },
    ]);
    const listed = (await runControlOperation(
      host.core,
      host.core.main.id,
      "list_machines",
      {},
    )) as { machines: object[] };
    expect(listed.machines).toMatchObject([
      { machine_id: "builder", enabled: true, assignment: "automatic" },
      { machine_id: "runner", enabled: true, assignment: "on_request" },
    ]);
    configure("project", { mode: "isolated", remoteTargets: ["builder", "runner"] });
    const dedicated = (await runControlOperation(
      host.core,
      host.core.main.id,
      "list_machines",
      {},
    )) as { machines: object[] };
    expect(dedicated.machines).toMatchObject([
      { assignment: "automatic" },
      { assignment: "automatic" },
    ]);
  } finally {
    await shutdown();
  }
});

test("machine queries report the real inventory without addresses or recovery data", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "auto", isolateDelegates: true });
    host.core.machines = createMachineInventory(host.core, () => machines);
    const query = (method: string, params: object = {}) =>
      runControlOperation(host.core, host.core.main.id, method, params) as any;
    expect((await query("list_machines")).machines).toMatchObject([
      { machine_id: "plain", enabled: false, status: "online" },
      { machine_id: "gpu", enabled: false, status: "online" },
    ]);
    expect((await query("list_machines")).machines[0].assignment).toBeUndefined();
    const capabilities = await query("get_machine_capabilities", {
      machine_id: "gpu",
    });
    expect(capabilities.tools).toContain("nvidia-smi");
    expect(capabilities.limits).toMatchObject({
      cpu: null,
      memoryMiB: null,
      diskGiB: null,
    });
    expect(JSON.stringify(capabilities)).not.toContain("gpu.internal");
    await expect(
      query("get_machine_status", { machine_id: "absent" }),
    ).rejects.toThrow();

    const spawned = await host.core.spawn(host.core.main.id, {
      engine: "claude",
      prompt: "Inspect",
    });
    await host.core.waitTask(host.core.main.id, spawned.id);
    const stored = host.core.tasks.find(
      (candidate) => candidate.id === spawned.id,
    )!;
    const placedOn = stored.executionTarget!;
    stored.recoveryTarget = "user@secret.internal";
    host.core.machines = createMachineInventory(host.core, () => [
      { id: placedOn, name: "Build" },
    ]);
    const tasks = await query("get_machine_tasks", { machine_id: placedOn });
    expect(tasks.tasks).toMatchObject([{ task_id: spawned.id }]);
    const delivery = await query("get_remote_task_result", {
      task_id: spawned.id,
    });
    expect(delivery).toMatchObject({
      state: "completed",
      machine_id: placedOn,
      result: "Isolated reply",
    });
    expect(JSON.stringify(delivery)).not.toContain("secret.internal");
  } finally {
    await shutdown();
  }
});

test("the principal sends a direct SSH task to an enabled SSH machine by naming a folder there", async () => {
  const { host, configure, targets, shutdown } = await openWorkspace();
  try {
    const knownMachines = () => [
      { id: "runner", name: "Runner", kind: "ssh" as const },
      { id: "builder", name: "Build" },
    ];
    host.core.machines = createMachineInventory(host.core, knownMachines);
    attachPolicy(
      host.core,
      host.plugins,
      async (target) => {
        targets.push(target);
        return { text: "" };
      },
      knownMachines,
    );
    const spawnOnRunner = (overrides: object = {}) =>
      runControlOperation(host.core, host.core.main.id, "spawn_agent", {
        prompt: "Check the service",
        machine_id: "runner",
        directory: "/srv/app",
        ...overrides,
      }) as Promise<any>;
    const allowed = {
      mode: "auto" as const,
      remoteTargets: ["runner", "builder"],
      internet: true,
    };
    configure("project", { ...allowed, credentials: false });
    await expect(spawnOnRunner()).rejects.toThrow(
      t("execution.sshTaskUnavailable"),
    );
    configure("project", { ...allowed, credentials: true });
    await expect(spawnOnRunner({ directory: "srv/app" })).rejects.toThrow(
      t("execution.sshDirectory"),
    );
    await expect(spawnOnRunner({ machine_id: "builder" })).rejects.toThrow(
      t("execution.sshTaskUnavailable"),
    );
    await expect(spawnOnRunner({ machine_id: "absent" })).rejects.toThrow(
      t("execution.unknownMachine"),
    );
    await expect(
      runControlOperation(
        { main: {}, actor: () => ({}) } as any,
        "delegate",
        "spawn_agent",
        { prompt: "Check", machine_id: "runner", directory: "/srv/app" },
      ),
    ).rejects.toThrow(t("execution.sshPrincipalOnly"));
    const spawned = await spawnOnRunner({ editing: true, engine: "claude" });
    const finished = await host.core.waitTask(host.core.main.id, spawned.id);
    expect(finished).toMatchObject({
      sshDirectory: "/srv/app",
      executionTarget: "runner",
      machineName: "Runner",
      placementReason: "ssh",
      isolated: true,
      editing: true,
      engine: host.core.main.engine,
      state: "failed",
      error: t("execution.targetChanged"),
    });
    await expect(spawnOnRunner({ depends_on: ["absent"] })).rejects.toThrow(
      t("core.taskNotFound"),
    );
    await expect(spawnOnRunner({ retry_of: "absent" })).rejects.toThrow(
      t("core.retryNotFound"),
    );
    expect(targets).toEqual([]);
  } finally {
    await shutdown();
  }
});

test("the dedicated principal keeps going when one delegate cannot start", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "isolated" });
    const prompts: string[] = [];
    attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
      const nonce = /Envelope: \{"codebun":"([a-f0-9-]+)"/.exec(
        job.prompt,
      )?.[1];
      if (!nonce) return { text: "file read" };
      prompts.push(job.prompt);
      if (job.prompt.includes("Delegate reports")) return { text: "done" };
      return {
        text: JSON.stringify({
          codebun: nonce,
          request: {
            action: "delegate",
            tasks: [
              { prompt: "redo", task: "quick", retry_of: "unknown-task" },
              { prompt: "read a file", task: "quick" },
            ],
          },
        }),
      };
    });
    expect(await host.core.send("Coordinate this"), host.core.notice).toBe(
      true,
    );
    expect(prompts.at(-1)).toContain("Delegate not started");
    expect(prompts.at(-1)).toContain("file read");
    expect(host.core.tasks).toHaveLength(1);
  } finally {
    await shutdown();
  }
});

test("unknown capabilities and pinned mismatches cannot satisfy host requirements", () => {
  const needsGpu = task({ tools: ["nvidia-smi"] });
  expect(() =>
    selectDelegateTarget(
      needsGpu,
      hybrid,
      [{ id: "gpu", name: "unknown" }],
      [],
    ),
  ).toThrow();
  expect(() =>
    selectDelegateTarget(
      { ...needsGpu, executionTarget: "plain" },
      hybrid,
      machines,
      [],
    ),
  ).toThrow();
  expect(selectDelegateTarget(task({}), hybrid, [], [])).toBeUndefined();
});

test("tests prefer a local agent, desktop MCP requires one and remote-only stays remote", () => {
  const distribute = { ...hybrid, isolateDelegates: false };
  expect(
    selectDelegateTarget(task({ tests: true }), distribute, machines, []),
  ).toBeUndefined();
  expect(
    selectDelegateTarget(task({ mcp: true }), distribute, machines, []),
  ).toBeUndefined();
  expect(
    selectDelegateTarget(task({ tests: true }), hybrid, machines, []),
  ).toBe("plain");
  expect(() =>
    selectDelegateTarget(task({ mcp: true }), hybrid, machines, []),
  ).toThrow();
});

test("the dedicated principal can wait for one background task and retains its report at the exchange limit", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "isolated" });
    const { coordinateRemote } =
      await import("../src/host/execution/principal");
    let calls = 0;
    const answer = await coordinateRemote(
      host.core,
      "read only",
      new AbortController().signal,
      async (prompt, nonce) => {
        calls++;
        const request =
          calls === 1
            ? {
                action: "delegate",
                wait: false,
                tasks: [{ name: "Lia", task: "quick", prompt: "read only" }],
              }
            : calls === 2
              ? { action: "wait", task: host.core.tasks[0]?.id }
              : { action: "invalid" };
        if (calls === 2) expect(prompt).toContain("Started tasks");
        return {
          status: "completed",
          text: JSON.stringify({ codebun: nonce, request }),
        };
      },
    );
    expect(calls).toBe(6);
    expect(answer.text).toContain("Isolated reply");
    expect(host.core.tasks).toHaveLength(1);
  } finally {
    await shutdown();
  }
});

test("recovering an unknown direct SSH task enforces permissions and never applies a patch", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "auto",
      isolateDelegates: true,
      internet: true,
      credentials: true,
    });
    const { recoverDelivery } = await import("../src/host/execution/recovery");
    const spawned = await host.core.spawn(host.core.main.id, {
      engine: "claude",
      prompt: "inspect",
    });
    await host.core.waitTask(host.core.main.id, spawned.id);
    const stored = host.core.taskList.get(spawned.id)!;
    Object.assign(stored, {
      sshDirectory: "/srv/project",
      state: "unknown",
      editing: true,
      recoveryId: crypto.randomUUID(),
      recoveryTarget: "demo.invalid",
    });
    const access = {
      machines: () => [
        {
          id: "builder",
          name: "test",
          kind: "ssh" as const,
          address: "demo.invalid",
        },
      ],
      retrieve: async () => ({ text: "done" }),
    };
    await expect(
      recoverDelivery(host.core, stored.id, {
        ...access,
        retrieve: async () => ({ text: "malformed", patch: "unwanted" }),
      }),
    ).rejects.toThrow();
    expect(stored.state).toBe("unknown");
    configure("project", {
      mode: "auto",
      isolateDelegates: true,
      internet: true,
      credentials: false,
    });
    await expect(
      recoverDelivery(host.core, stored.id, access),
    ).rejects.toThrow();
    configure("project", {
      mode: "auto",
      isolateDelegates: true,
      internet: true,
      credentials: true,
    });
    await recoverDelivery(host.core, stored.id, access);
    expect(stored.result).toBe("done");
    expect(stored.state).toBe("completed");
    expect(stored.recoveryId).toBeUndefined();
  } finally {
    await shutdown();
  }
});
