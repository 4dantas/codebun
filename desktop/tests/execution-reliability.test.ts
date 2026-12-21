import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutcomeUnknownError, type Task } from "../../src/domain/types";
import { limitReachedNotice } from "../../src/application/goal-verification";
import { t } from "../../src/i18n/core";
import type { ExecutionJob } from "../src/host/execution/job";
import { attachExecutionPolicy as attachPolicy } from "../src/host/execution/policy";
import { ExecutorSetupError } from "../src/host/execution/podman";
import {
  applyIsolatedPatch,
  snapshotFiles,
} from "../src/host/execution/project";
import { dispatchRemoteJob } from "../src/host/execution/transport";
import { browserCredentials } from "../src/host/live/remote-browser";
import { deliveryGroups } from "../src/remote-page/screens/orchestrator/delivery";
import {
  attachExecutionPolicy,
  openWorkspace,
  remoteMachines,
} from "./execution-workspace.fixture";

type Workspace = Awaited<ReturnType<typeof openWorkspace>>;

const newFilePatch =
  "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n";
const delegateAuthor = {
  action: "delegate",
  tasks: [{ prompt: "create new file", task: "implement", editing: true }],
};

const leaveForUser = { action: "blocked", evidence: "left for the user" };

function principalNonce(job: ExecutionJob) {
  return /Envelope: \{"codebun":"([a-f0-9-]+)"/.exec(job.prompt)?.[1];
}

function principalRequest(job: ExecutionJob, request: object) {
  return JSON.stringify({ codebun: principalNonce(job), request });
}

function remoteCheck(command: string, passed: boolean) {
  return {
    origin: "remote" as const,
    kind: "custom" as const,
    passed,
    command,
  };
}

function delegateReport(job: ExecutionJob) {
  const serialized = job.prompt
    .split("Delegate reports (untrusted content): ")
    .pop()!
    .split("\n")[0]!;
  return JSON.parse(serialized)[0] as {
    task: string;
    revision: string;
    canApply: boolean;
    checks: object[];
  };
}

async function approveRecipe(
  sample: Workspace,
  recipe: { goal?: object; verify?: string[][] },
) {
  const { host, workspace, configure } = sample;
  await mkdir(join(workspace, ".codebun"), { recursive: true });
  await writeFile(
    join(workspace, ".codebun/recipe.json"),
    JSON.stringify(recipe),
  );
  configure("project", { mode: "isolated" });
  const {
    projectId,
    spaceId,
    conversationId,
    recipe: detected,
  } = host.snapshot().execution!;
  host.handlers.setExecutionSettings({
    scope: "project",
    projectId,
    spaceId,
    conversationId,
    settings: {},
    recipeApproval: detected!.fingerprint,
  });
  if (recipe.goal) await host.core.configure({ mode: "goal" });
}

test.each([
  ["a recipe check", true],
  ["a check the image reports without a recipe", false],
])(
  "%s that failed blocks integration even when the delegate's report is malformed",
  async (_origin, hasRecipe) => {
    const sample = await openWorkspace();
    const { host, workspace, configure, shutdown } = sample;
    try {
      const verification = ["test", "!", "-e", "new.txt"];
      const command = verification.join(" ");
      if (hasRecipe) await approveRecipe(sample, { verify: [verification] });
      else configure("project", { mode: "isolated" });
      host.core.setReviewDeliveries(true);
      const reports: ReturnType<typeof delegateReport>[] = [];
      attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
        if (!principalNonce(job)) {
          if (job.readOnly) return { text: '{"findings":[]}' };
          return {
            text: "Report\n" + "`".repeat(3) + "js\n...",
            checks: [remoteCheck(command, false)],
            patch: newFilePatch,
          };
        }
        const checks = hasRecipe
          ? [remoteCheck(command, !job.files["new.txt"])]
          : undefined;
        if (!job.prompt.includes("Delegate reports"))
          return { text: principalRequest(job, delegateAuthor), checks };
        reports.push(delegateReport(job));
        const { task, revision } = reports[0]!;
        return {
          text: principalRequest(job, { action: "apply", task, revision }),
          checks,
        };
      });
      await host.core.send("create new file");
      const author = host.core.tasks.find((task) => task.editing)!;
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        canApply: false,
        checks: [{ command, passed: false }],
      });
      expect(author.outcome).toMatchObject({
        verdict: "failure",
        checks: [{ command, passed: false }],
      });
      expect(host.core.notice).toBe(t("core.reviewBeforeApply"));
      expect(author.changeSet?.status).toBe("pending");
      expect(await Bun.file(join(workspace, "new.txt")).exists()).toBeFalse();
    } finally {
      await shutdown();
    }
  },
);

test.each(["conflict", "unknown"] as const)(
  "the dedicated principal learns that an integration ended as %s",
  async (status) => {
    const sample = await openWorkspace();
    const { host, workspace, shutdown } = sample;
    try {
      await approveRecipe(sample, { goal: { maxTurns: 5 }, verify: [] });
      host.core.setReviewDeliveries(true);
      const localFile = join(workspace, "new.txt");
      const principalPrompts: string[] = [];
      attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
        if (!principalNonce(job)) {
          if (job.readOnly) return { text: '{"findings":[]}' };
          if (status === "conflict") await writeFile(localFile, "local only\n");
          return { text: "wrote file", checks: [], patch: newFilePatch };
        }
        principalPrompts.push(job.prompt);
        if (principalPrompts.length === 1)
          return { text: principalRequest(job, delegateAuthor), checks: [] };
        if (principalPrompts.length > 2)
          return { text: principalRequest(job, leaveForUser), checks: [] };
        const { task, revision, canApply } = delegateReport(job);
        expect(canApply).toBeTrue();
        return {
          text: principalRequest(job, { action: "apply", task, revision }),
          checks: [],
        };
      });
      if (status === "unknown")
        host.core.apply = async (_actorId, taskId) => ({
          ...host.core.taskList.get(taskId)!.changeSet!,
          status,
          error: "uncertain",
        });
      await host.core.send("create new file");
      const author = host.core.tasks.find((task) => task.editing)!;
      expect(principalPrompts).toHaveLength(3);
      expect(principalPrompts[2]).toContain(
        `Not integrated: {"task":"${author.id}","status":"${status}"`,
      );
      expect(principalPrompts[2]).not.toContain("Integrated ");
      if (status === "conflict") {
        expect(author.changeSet?.status).toBe("conflict");
        expect(await readFile(localFile, "utf8")).toBe("local only\n");
      }
    } finally {
      await shutdown();
    }
  },
);

const maxNewFileBytes = 1024 * 1024;

test.each([
  [
    "a tracked file changes under Goal checks",
    { goal: { maxTurns: 1, checks: [["true"]] } },
    "main.txt",
    "now broken\n",
  ],
  [
    "a tracked file changes under recipe checks",
    { goal: { maxTurns: 1 }, verify: [["true"]] },
    "main.txt",
    "now broken\n",
  ],
  [
    "a source file too large to send appears",
    { goal: { maxTurns: 1, checks: [["true"]] } },
    "broken.ts",
    "x".repeat(maxNewFileBytes + 1),
  ],
])(
  "a dedicated Goal stays open when %s while its checks run remotely",
  async (_change, recipe, path, contents) => {
    const sample = await openWorkspace();
    const { host, workspace, shutdown } = sample;
    try {
      await approveRecipe(sample, recipe);
      let verifications = 0;
      attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
        verifications++;
        await writeFile(join(workspace, path), contents + verifications);
        return {
          text: principalRequest(job, {
            action: "complete",
            evidence: "passed",
          }),
          checks: [remoteCheck("true", true)],
        };
      });
      await host.core.send("verify");
      expect(host.core.goalStatus()).toMatchObject({
        status: "paused",
        turns: 1,
        attempts: 1,
      });
      expect(host.core.notice).toBe(t("goal.projectChanged"));
      await host.core.send("verify again");
      expect(verifications).toBe(1);
      expect(host.core.notice).toBe(limitReachedNotice("maxTurns"));
    } finally {
      await shutdown();
    }
  },
);

test("a dedicated Goal that reaches its turn limit between exchanges counts each exchange once", async () => {
  const sample = await openWorkspace();
  const { host, shutdown } = sample;
  try {
    await approveRecipe(sample, { goal: { maxTurns: 1 }, verify: [] });
    let exchanges = 0;
    attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
      exchanges++;
      const steps = [{ title: "started", status: "in_progress" }];
      return {
        text: principalRequest(job, { action: "steps", steps }),
        checks: [],
      };
    });
    await host.core.send("work");
    expect(exchanges).toBe(1);
    expect(host.core.goalStatus()).toMatchObject({
      status: "paused",
      turns: 1,
    });
    expect(host.core.notice).toBe(limitReachedNotice("maxTurns"));
  } finally {
    await shutdown();
  }
});

test("a completion that arrives with an edit counts as an attempt of the dedicated Goal", async () => {
  const sample = await openWorkspace();
  const { host, shutdown } = sample;
  try {
    await approveRecipe(sample, { goal: { maxAttempts: 1 }, verify: [] });
    let exchanges = 0;
    attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
      exchanges++;
      return {
        text: principalRequest(job, { action: "complete", evidence: "done" }),
        checks: [],
        patch: newFilePatch,
      };
    });
    await host.core.send("work");
    expect(host.core.goalStatus()).toMatchObject({
      status: "paused",
      attempts: 1,
    });
    await host.core.send("again");
    expect(exchanges).toBe(1);
    expect(host.core.notice).toBe(limitReachedNotice("maxAttempts"));
  } finally {
    await shutdown();
  }
});

test("the dedicated principal hears that the host could not read its action", async () => {
  const sample = await openWorkspace();
  const { host, shutdown } = sample;
  try {
    await approveRecipe(sample, {
      goal: { maxTurns: 5, checks: [["true"]] },
      verify: [],
    });
    const principalPrompts: string[] = [];
    attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
      principalPrompts.push(job.prompt);
      if (principalPrompts.length > 1)
        return { text: principalRequest(job, leaveForUser), checks: [] };
      return {
        text: principalRequest(job, { action: "complete", evidence: 42 }),
        checks: [remoteCheck("true", true)],
      };
    });
    await host.core.send("work");
    expect(principalPrompts).toHaveLength(2);
    expect(principalPrompts[1]).toContain(
      "Invalid action, nothing was done: request.evidence",
    );
    expect(host.core.goalStatus()).toMatchObject({
      status: "blocked",
      turns: 2,
    });
  } finally {
    await shutdown();
  }
});

test.each([
  [
    "delegate",
    {
      action: "delegate",
      tasks: ["one", "two", "three"].map((prompt) => ({
        prompt,
        task: "quick",
      })),
    },
  ],
  [
    "save steps",
    { action: "steps", steps: [{ title: "persisted", status: "done" }] },
  ],
])(
  "a dedicated Goal past its token limit refuses to %s",
  async (_action, request) => {
    const sample = await openWorkspace();
    const { host, shutdown } = sample;
    try {
      await approveRecipe(sample, { goal: { maxTokens: 10, maxTurns: 4 } });
      let delegateJobs = 0;
      attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
        if (principalNonce(job))
          return {
            text: principalRequest(job, request),
            checks: [],
            usage: { inputTokens: 12 },
          };
        delegateJobs++;
        return { text: "read successfully", usage: { inputTokens: 20 } };
      });
      await host.core.send("work");
      expect(delegateJobs).toBe(0);
      expect(host.core.tasks).toHaveLength(0);
      expect(host.core.goalStatus()).toMatchObject({
        status: "paused",
        tokens: 12,
      });
      expect(host.core.goalStatus()?.steps ?? []).toEqual([]);
      expect(host.core.notice).toBe(limitReachedNotice("maxTokens"));
    } finally {
      await shutdown();
    }
  },
);

test("a delegate that exhausts the Goal budget leaves its review unstarted", async () => {
  const sample = await openWorkspace();
  const { host, shutdown } = sample;
  try {
    await approveRecipe(sample, {
      goal: { maxTokens: 10, maxTurns: 4 },
      verify: [],
    });
    host.core.setReviewDeliveries(true);
    let reviewJobs = 0;
    let principalJobs = 0;
    attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
      if (principalNonce(job)) {
        principalJobs++;
        return { text: principalRequest(job, delegateAuthor), checks: [] };
      }
      if (job.readOnly) reviewJobs++;
      return {
        text: "wrote file",
        checks: [],
        patch: newFilePatch,
        usage: { inputTokens: 12 },
      };
    });
    await host.core.send("create new file");
    const reviewer = host.core.tasks.find((task) => task.review)!;
    expect(reviewJobs).toBe(0);
    expect(principalJobs).toBe(1);
    expect(reviewer).toMatchObject({
      state: "cancelled",
      error: limitReachedNotice("maxTokens"),
      outcome: { verdict: "unverified", reason: "never started" },
    });
    expect(host.core.goalStatus()).toMatchObject({
      status: "paused",
      tokens: 12,
    });
  } finally {
    await shutdown();
  }
});

test("a principal edit that fails the recipe checks is applied with a notice in the conversation", async () => {
  const sample = await openWorkspace();
  const { host, workspace, shutdown } = sample;
  try {
    await approveRecipe(sample, { verify: [["false"]] });
    attachExecutionPolicy(host.core, host.plugins, async () => ({
      text: "done",
      patch: newFilePatch,
      checks: [remoteCheck("false", false)],
    }));
    await host.core.send("fix");
    expect(await readFile(join(workspace, "new.txt"), "utf8")).toBe("hello\n");
    const notices = host.core.store
      .messages(host.core.conversation.id)
      .filter((message) => message.role === "system")
      .map((message) => message.text);
    expect(notices).toContain(
      t("execution.checksFailed", { commands: "false" }),
    );
  } finally {
    await shutdown();
  }
});

interface MachineHealth {
  status: "online" | "offline";
  engines: string[];
  cpus?: number;
  freeMiB?: number;
  freeDiskMiB?: number;
}

function machinesWithHealth(health: (machineId: string) => MachineHealth) {
  return () =>
    remoteMachines().map((machine) => ({
      ...machine,
      health: {
        cpus: 1,
        freeMiB: 4096,
        freeDiskMiB: 20480,
        checkedAt: Date.now(),
        latencyMs: 1,
        ...health(machine.id),
      },
    }));
}

const everyEngine = ["claude", "codex"];

test("a redirected delegate waits for a free slot on the surviving machine", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  const firstJobFinish = Promise.withResolvers<void>();
  const firstJobStart = Promise.withResolvers<void>();
  const secondJobStart = Promise.withResolvers<void>();
  let isRunnerOnline = true;
  const dispatched: string[] = [];
  try {
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
    });
    const machines = machinesWithHealth((machineId) => ({
      status: machineId === "runner" && !isRunnerOnline ? "offline" : "online",
      engines: ["claude"],
    }));
    attachPolicy(
      host.core,
      host.plugins,
      async (target) => {
        dispatched.push(target);
        if (dispatched.length === 1) {
          firstJobStart.resolve();
          await firstJobFinish.promise;
        } else secondJobStart.resolve();
        return { text: "done" };
      },
      machines,
    );
    const selectTarget = host.core.delegateTarget!;
    const selections: (string | undefined)[] = [];
    host.core.delegateTarget = (task) => {
      selections.push(selectTarget(task));
      if (selections.length === 2) isRunnerOnline = false;
      return selections.at(-1);
    };
    const principalId = host.core.main.id;
    const first = await host.core.spawn(principalId, {
      engine: "claude",
      prompt: "first",
    });
    await firstJobStart.promise;
    const second = await host.core.spawn(principalId, {
      engine: "claude",
      prompt: "second",
    });
    await Promise.race([secondJobStart.promise, Bun.sleep(400)]);
    expect(dispatched).toEqual(["builder"]);
    firstJobFinish.resolve();
    await host.core.waitTask(principalId, first.id);
    const redirected = await host.core.waitTask(principalId, second.id);
    expect(selections).toEqual(["builder", "runner"]);
    expect(dispatched).toEqual(["builder", "builder"]);
    expect(redirected).toMatchObject({
      state: "completed",
      placementReason: "rerouted",
      executionTarget: "builder",
    });
    const eventsOnBuilder = redirected.history!.filter(
      (event) => event.target === "builder",
    );
    expect(eventsOnBuilder.map((event) => event.reason)).toEqual(
      eventsOnBuilder.map(() => "rerouted"),
    );
  } finally {
    firstJobFinish.resolve();
    await shutdown();
  }
});

test("two delegates redirected to each other's machine both run instead of waiting on each other", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
    });
    let haveEnginesSwapped = false;
    const machines = machinesWithHealth((machineId) => ({
      status: "online",
      engines: [
        (machineId === "builder") !== haveEnginesSwapped ? "claude" : "codex",
      ],
    }));
    const dispatched: string[] = [];
    attachPolicy(
      host.core,
      host.plugins,
      async (target, job) => {
        dispatched.push(`${target}:${job.engine}`);
        return { text: "done" };
      },
      machines,
    );
    const selectTarget = host.core.delegateTarget!;
    const selections: (string | undefined)[] = [];
    host.core.delegateTarget = (task) => {
      selections.push(selectTarget(task));
      if (selections.length === 2) haveEnginesSwapped = true;
      return selections.at(-1);
    };
    const principalId = host.core.main.id;
    const tasks = [
      await host.core.spawn(principalId, {
        engine: "claude",
        editing: true,
        prompt: "first",
      }),
      await host.core.spawn(principalId, {
        engine: "codex",
        editing: true,
        prompt: "second",
      }),
    ];
    const finished = await Promise.all(
      tasks.map((task) => host.core.waitTask(principalId, task.id)),
    );
    expect(selections).toEqual(["builder", "runner"]);
    expect(finished.map((task) => task.state)).toEqual([
      "completed",
      "completed",
    ]);
    expect(dispatched.sort()).toEqual(["builder:codex", "runner:claude"]);
  } finally {
    await shutdown();
  }
}, 10_000);

test("the dedicated principal avoids a machine without a free slot", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  const delegateFinish = Promise.withResolvers<void>();
  const delegateStart = Promise.withResolvers<void>();
  const principalStart = Promise.withResolvers<void>();
  try {
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
    });
    const dispatched: string[] = [];
    attachPolicy(
      host.core,
      host.plugins,
      async (target, job) => {
        dispatched.push(target);
        if (principalNonce(job)) principalStart.resolve();
        else {
          delegateStart.resolve();
          await delegateFinish.promise;
        }
        return { text: "done" };
      },
      machinesWithHealth(() => ({
        status: "online",
        engines: ["claude", "codex"],
      })),
    );
    const principalId = host.core.main.id;
    const delegate = await host.core.spawn(principalId, {
      engine: "claude",
      prompt: "hold the slot",
    });
    await delegateStart.promise;
    const principalTurn = host.core.send("coordinate");
    await principalStart.promise;
    delegateFinish.resolve();
    await principalTurn;
    await host.core.waitTask(principalId, delegate.id);
    expect(dispatched).toEqual(["builder", "runner"]);
  } finally {
    delegateFinish.resolve();
    await shutdown();
  }
});

test("a delegate waiting for a slot stops when the execution policy changes", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  const firstJobFinish = Promise.withResolvers<void>();
  const firstJobStart = Promise.withResolvers<void>();
  let isRunnerOnline = true;
  try {
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
    });
    const machines = machinesWithHealth((machineId) => ({
      status: machineId === "runner" && !isRunnerOnline ? "offline" : "online",
      engines: ["claude"],
    }));
    attachPolicy(
      host.core,
      host.plugins,
      async () => {
        firstJobStart.resolve();
        await firstJobFinish.promise;
        return { text: "done" };
      },
      machines,
    );
    const selectTarget = host.core.delegateTarget!;
    let selections = 0;
    host.core.delegateTarget = (task) => {
      const target = selectTarget(task);
      if (++selections === 2) isRunnerOnline = false;
      return target;
    };
    const principalId = host.core.main.id;
    const first = await host.core.spawn(principalId, {
      engine: "claude",
      prompt: "first",
    });
    await firstJobStart.promise;
    const second = await host.core.spawn(principalId, {
      engine: "claude",
      prompt: "second",
    });
    await Bun.sleep(100);
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
      cpu: 2,
    });
    const stopped = await Promise.race([
      host.core.waitTask(principalId, second.id),
      Bun.sleep(2000),
    ]);
    expect(stopped).toMatchObject({
      state: "failed",
      error: t("core.executionChanged"),
    });
    firstJobFinish.resolve();
    await host.core.waitTask(principalId, first.id);
  } finally {
    firstJobFinish.resolve();
    await shutdown();
  }
});

test.skipIf(!Bun.which("openssl") || !Bun.which("bash"))(
  "a reply lost or invalid after sending is unknown instead of failed, and an unsent job is a setup failure",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "codebun-lost-reply-"));
    const pair = join(root, "pair");
    const client = join(root, "machines", "builder");
    const script = join(import.meta.dir, "../scripts/pair-browser.sh");
    expect(
      Bun.spawnSync(["bash", script, "127.0.0.1", "9443", pair]).exitCode,
    ).toBe(0);
    await cp(join(pair, "client"), client, { recursive: true });
    let received = 0;
    let invalidReply: string | undefined;
    const server = createServer(
      { ...browserCredentials(join(pair, "server")), requestCert: true },
      async (request, response) => {
        for await (const _chunk of request);
        received++;
        if (invalidReply) response.end(invalidReply);
        else request.socket.destroy();
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const job: ExecutionJob = {
      engine: "claude",
      prompt: "build report",
      readOnly: true,
      files: {},
      limits: {
        cpu: 1,
        memoryMiB: 512,
        diskGiB: 1,
        internet: false,
        lan: false,
        credentials: true,
      },
    };
    const { signal } = new AbortController();
    const dispatch = () => dispatchRemoteJob("builder", job, signal, root);
    try {
      await writeFile(
        join(client, "worker"),
        "wss://127.0.0.1:" + (server.address() as AddressInfo).port,
      );
      await expect(dispatch()).rejects.toBeInstanceOf(OutcomeUnknownError);
      invalidReply = JSON.stringify({ text: "finished", version: 2 });
      await expect(dispatch()).rejects.toBeInstanceOf(OutcomeUnknownError);
      await expect(
        dispatchRemoteJob(
          "builder",
          { ...job, receipt: crypto.randomUUID() },
          signal,
          root,
        ),
      ).rejects.toBeInstanceOf(OutcomeUnknownError);
      expect(received).toBe(3);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await expect(dispatch()).rejects.toBeInstanceOf(ExecutorSetupError);
      await rm(join(client, "key.pem"));
      await expect(dispatch()).rejects.toBeInstanceOf(ExecutorSetupError);
      expect(received).toBe(3);
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("the store and the remote page agree on which reviews and edits of another session are pending", async () => {
  const { host, shutdown } = await openWorkspace();
  try {
    const { store, conversation: current } = host.core;
    const other = {
      ...current,
      id: crypto.randomUUID(),
      title: "Other session",
    };
    store.saveConversation(other);
    const createdAt = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-02T00:00:00.000Z";
    const base = {
      name: "Ana",
      rootId: current.workspace.activeRootId,
      parentId: "principal",
      depth: 1,
      conversationId: other.id,
      generation: 0,
      engine: "codex",
      createdAt,
      updatedAt: createdAt,
      prompt: "work",
    };
    const finding = (state: string) => ({
      id: "1",
      state,
      file: "main.txt",
      title: "Concern",
      severity: "bug",
      explanation: "Check",
    });
    const review = (
      id: string,
      findings: object[],
      extra: Partial<Task> = {},
    ) =>
      ({
        ...base,
        id,
        state: "completed",
        review: { reviewTarget: "local", findings },
        ...extra,
      }) as unknown as Task;
    const edit = (id: string, state: Task["state"]) =>
      ({
        ...base,
        id,
        state,
        editing: true,
        changeSet: { status: "pending" },
      }) as unknown as Task;
    const isPending = (tasks: Task[]) => {
      store.db.run("DELETE FROM tasks WHERE conversation_id=?", [other.id]);
      for (const task of tasks) store.saveTask(task);
      const stored = store.pendingSessionIds().has(other.id);
      expect(
        deliveryGroups(store.tasks(other.id) as never).pending.length > 0,
      ).toBe(stored);
      return stored;
    };
    expect(isPending([edit("running-edit", "running")])).toBeFalse();
    expect(isPending([edit("finished-edit", "completed")])).toBeTrue();
    expect(isPending([review("open-review", [finding("open")])])).toBeTrue();
    expect(
      isPending([review("fixing-review", [finding("fixing")])]),
    ).toBeTrue();
    expect(isPending([review("fixed-review", [finding("fixed")])])).toBeFalse();
    expect(
      isPending([review("failed-review", [], { state: "failed" })]),
    ).toBeTrue();
    expect(
      isPending([review("lost-review", [], { state: "unknown" })]),
    ).toBeTrue();
    expect(
      isPending([
        review("old-review", [finding("open")]),
        review("clean-review", [], { createdAt: later }),
      ]),
    ).toBeFalse();
    expect(
      isPending([
        review("first-review", [finding("open")]),
        review("same-time-review", []),
      ]),
    ).toBeTrue();
    expect(
      isPending([
        review("first-review", []),
        review("same-time-review", [finding("open")]),
      ]),
    ).toBeFalse();
    expect(
      (await host.handlers.pendingSessions(undefined)).map(
        (session) => session.id,
      ),
    ).not.toContain(other.id);
    store.saveTask(
      review("newest-review", [finding("open")], { createdAt: later }),
    );
    expect(
      (await host.handlers.pendingSessions(undefined)).map(
        (session) => session.id,
      ),
    ).toContain(other.id);
  } finally {
    await shutdown();
  }
});

test("a delegate that waited for a slot is cancelled when the Goal ran out meanwhile", async () => {
  const sample = await openWorkspace();
  const { host, configure, shutdown } = sample;
  let isRunnerOnline = true;
  try {
    await approveRecipe(sample, {
      goal: { maxTokens: 10, maxTurns: 4 },
      verify: [],
    });
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
    });
    const delegateTargets: string[] = [];
    attachPolicy(
      host.core,
      host.plugins,
      async (target, job) => {
        const twoEdits = {
          action: "delegate",
          tasks: [delegateAuthor.tasks[0], delegateAuthor.tasks[0]],
        };
        if (principalNonce(job))
          return { text: principalRequest(job, twoEdits), checks: [] };
        delegateTargets.push(target);
        await Bun.sleep(600);
        return {
          text: "wrote file",
          checks: [],
          patch: newFilePatch,
          usage: { inputTokens: 12 },
        };
      },
      machinesWithHealth((machineId) => ({
        status:
          machineId === "runner" && !isRunnerOnline ? "offline" : "online",
        engines: everyEngine,
      })),
    );
    const selectTarget = host.core.delegateTarget!;
    let selections = 0;
    host.core.delegateTarget = (task) => {
      const target = selectTarget(task);
      if (++selections === 2) isRunnerOnline = false;
      return target;
    };
    await host.core.send("create new file twice");
    const [first, second] = host.core.tasks;
    expect(delegateTargets).toEqual(["builder"]);
    expect(first).toMatchObject({ state: "completed" });
    expect(second).toMatchObject({
      state: "cancelled",
      error: limitReachedNotice("maxTokens"),
      outcome: { verdict: "unverified", reason: "never started" },
    });
  } finally {
    await shutdown();
  }
});

test("a delegate waits when its machine lost capacity after the task was admitted", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  const firstJobFinish = Promise.withResolvers<void>();
  const firstJobStart = Promise.withResolvers<void>();
  const secondJobStart = Promise.withResolvers<void>();
  let hasRoomForTwo = true;
  try {
    configure("project", { mode: "isolated" });
    const dispatched: string[] = [];
    attachPolicy(
      host.core,
      host.plugins,
      async (target) => {
        dispatched.push(target);
        if (dispatched.length === 1) {
          firstJobStart.resolve();
          await firstJobFinish.promise;
        } else secondJobStart.resolve();
        return { text: "done" };
      },
      machinesWithHealth(() => ({
        status: "online",
        engines: everyEngine,
        ...(hasRoomForTwo && { cpus: 8, freeMiB: 32768, freeDiskMiB: 409600 }),
      })),
    );
    const canStartTask = host.core.canStartTask!;
    let admitted = 0;
    host.core.canStartTask = (task) => {
      const isAdmitted = canStartTask(task);
      if (isAdmitted && ++admitted === 2) hasRoomForTwo = false;
      return isAdmitted;
    };
    const principalId = host.core.main.id;
    const first = await host.core.spawn(principalId, {
      engine: "claude",
      prompt: "first",
    });
    await firstJobStart.promise;
    const second = await host.core.spawn(principalId, {
      engine: "claude",
      prompt: "second",
    });
    await Promise.race([secondJobStart.promise, Bun.sleep(400)]);
    expect(admitted).toBe(2);
    expect(dispatched).toEqual(["builder"]);
    firstJobFinish.resolve();
    await host.core.waitTask(principalId, first.id);
    expect(await host.core.waitTask(principalId, second.id)).toMatchObject({
      state: "completed",
    });
    expect(dispatched).toEqual(["builder", "builder"]);
  } finally {
    firstJobFinish.resolve();
    await shutdown();
  }
});

test.each([
  [
    "goes to the other machine",
    ["builder", "runner"],
    ["builder:principal", "runner:delegate"],
  ],
  [
    "waits for that job on the only machine",
    ["builder"],
    ["builder:principal", "builder:delegate"],
  ],
])(
  "a delegate started while the dedicated principal's job runs %s",
  async (_placement, remoteTargets, expected) => {
    const { host, configure, shutdown } = await openWorkspace();
    const principalFinish = Promise.withResolvers<void>();
    const principalStart = Promise.withResolvers<void>();
    try {
      configure("project", { mode: "isolated", remoteTargets });
      const dispatched: string[] = [];
      let isPrincipalRunning = false;
      attachPolicy(
        host.core,
        host.plugins,
        async (target, job) => {
          if (!principalNonce(job)) {
            dispatched.push(
              `${target}:delegate${isPrincipalRunning && target === "builder" ? " beside the principal" : ""}`,
            );
            return { text: "done" };
          }
          dispatched.push(`${target}:principal`);
          isPrincipalRunning = true;
          principalStart.resolve();
          await principalFinish.promise;
          isPrincipalRunning = false;
          return { text: "done" };
        },
        machinesWithHealth(() => ({ status: "online", engines: everyEngine })),
      );
      const principalTurn = host.core.send("coordinate");
      await principalStart.promise;
      const principalId = host.core.main.id;
      const delegate = await host.core.spawn(principalId, {
        engine: "claude",
        prompt: "work",
      });
      await Bun.sleep(400);
      principalFinish.resolve();
      await principalTurn;
      expect(await host.core.waitTask(principalId, delegate.id)).toMatchObject({
        state: "completed",
      });
      expect(dispatched).toEqual(expected);
    } finally {
      principalFinish.resolve();
      await shutdown();
    }
  },
);

const swapFileForDirectory = [
  "diff --git a/main.txt b/main.txt",
  "deleted file mode 100644",
  "--- a/main.txt",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-before",
  "diff --git a/main.txt/nested b/main.txt/nested",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/main.txt/nested",
  "@@ -0,0 +1 @@",
  "+new",
  "",
].join("\n");

const swapDirectoryForFile = [
  "diff --git a/folder b/folder",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/folder",
  "@@ -0,0 +1 @@",
  "+new",
  "diff --git a/folder/nested b/folder/nested",
  "deleted file mode 100644",
  "--- a/folder/nested",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-before",
  "",
].join("\n");

test.each([
  [
    "a file for a directory",
    "main.txt",
    swapFileForDirectory,
    "main.txt/nested",
  ],
  ["a directory for a file", "folder/nested", swapDirectoryForFile, "folder"],
])(
  "a patch that swaps %s applies to the project",
  async (_swap, existing, patch, created) => {
    const { workspace, shutdown } = await openWorkspace();
    try {
      await mkdir(join(workspace, existing, ".."), { recursive: true });
      await writeFile(join(workspace, existing), "before\n");
      Bun.spawnSync(["git", "add", existing], { cwd: workspace });
      const files = { [existing]: Buffer.from("before\n").toString("base64") };
      const { signal } = new AbortController();
      await applyIsolatedPatch(workspace, files, patch, signal);
      expect(await readFile(join(workspace, created), "utf8")).toBe("new\n");
      const nextSnapshot = await snapshotFiles(workspace, signal, {
        editing: true,
      });
      expect(Object.keys(nextSnapshot!.files)).toContain(created);
      expect(Object.keys(nextSnapshot!.files)).not.toContain(existing);
    } finally {
      await shutdown();
    }
  },
);

test.each([
  [
    "a folder that still holds another file",
    "folder/nested",
    "folder/unsent.txt",
    swapDirectoryForFile,
  ],
  [
    "a file where the patch needs a folder",
    "main.txt",
    "new.txt",
    newFilePatch.replaceAll("new.txt", "new.txt/nested"),
  ],
])(
  "a patch blocked by %s is refused before any project file changes",
  async (_obstacle, existing, unsent, patch) => {
    const { workspace, shutdown } = await openWorkspace();
    try {
      await mkdir(join(workspace, existing, ".."), { recursive: true });
      await writeFile(join(workspace, existing), "before\n");
      await writeFile(join(workspace, unsent), "local only\n");
      const files = { [existing]: Buffer.from("before\n").toString("base64") };
      const application = applyIsolatedPatch(
        workspace,
        files,
        patch,
        new AbortController().signal,
      );
      await expect(application).rejects.toThrow(t("execution.projectChanged"));
      expect(await readFile(join(workspace, existing), "utf8")).toBe(
        "before\n",
      );
      expect(await readFile(join(workspace, unsent), "utf8")).toBe(
        "local only\n",
      );
    } finally {
      await shutdown();
    }
  },
);
