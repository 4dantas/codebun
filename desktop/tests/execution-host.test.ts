import { recoverDelivery } from "../src/host/execution/recovery";
import { OutcomeUnknownError } from "../../src/domain/types";
import { saveExecutionSettings } from "../../src/application/execution-settings";
import { t } from "../../src/i18n/core";
import { LiveTaskBrowsers } from "../src/host/live/task-browsers";
import { IsolatedDesktop } from "../src/host/live/isolated-desktop";
import type { BrowserFrame } from "../../src/ports/live-browser";
import { runIsolatedJob } from "../src/host/execution/podman";
import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { mkdir, writeFile, readFile, symlink } from "node:fs/promises";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { git } from "../../src/adapters/process/process";
import type {
  ExecutionSettings,
  ExecutionScope,
} from "../../src/domain/execution-settings";
import { Host } from "../src/host/host";
import { composeMessage } from "../../src/adapters/workspace/composer-content";
import { attachExecutionPolicy as attachPolicy } from "../src/host/execution/policy";
import { browserPolicyKey } from "../src/host/execution/preferences";
import {
  eligibleRemotes,
  selectDelegateTarget,
} from "../src/host/execution/placement";
import { defaultExecutionSettings } from "../../src/domain/execution-settings";
import type { Task } from "../../src/domain/types";
import {
  environmentContext,
  installationContext,
} from "../src/host/execution/local-executor";
import {
  addAttachments,
  applyIsolatedPatch,
  snapshotFiles,
} from "../src/host/execution/project";
import type { ExecutionJob } from "../src/host/execution/job";

import {
  attachExecutionPolicy,
  openWorkspace,
  remoteMachines,
} from "./execution-workspace.fixture";

test("messages reach the selected agent in a folder without Git", async () => {
  const { host, native, configure, jobs, shutdown, workspace } =
    await openWorkspace({ hasRepository: false });
  try {
    await writeFile(join(workspace, "private.txt"), "local only");
    expect(await host.core.send("Standard chat"), host.core.notice).toBe(true);
    const localSessions = native.codex.sessions.length;
    configure("project", { mode: "isolated" });
    expect(await host.core.send("Isolated chat"), host.core.notice).toBe(true);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].prompt).toContain("Isolated chat");
    expect(jobs[0].readOnly).toBe(true);
    expect(jobs[0].prompt).toContain("no Git repository");
    expect(Object.keys(jobs[0].files)).toEqual([]);
    expect(native.codex.sessions).toHaveLength(localSessions);
    expect(await Bun.file(join(workspace, ".git/HEAD")).exists()).toBe(false);
    await git(workspace, ["init", "-q"]);
    expect(await host.core.send("Continue"), host.core.notice).toBe(true);
    expect(jobs[1].readOnly).toBe(false);
    expect(Object.keys(jobs[1].files)).toEqual(["private.txt"]);
  } finally {
    await shutdown();
  }
});

test("isolated planning outside Git sends no project files", async () => {
  const { host, configure, jobs, shutdown } = await openWorkspace({
    hasRepository: false,
  });
  try {
    host.core.conversation.mode = "plan";
    configure("project", { mode: "isolated" });
    expect(await host.core.send("Plan a project"), host.core.notice).toBe(true);
    expect(jobs[0]).toMatchObject({ readOnly: true, files: {} });
  } finally {
    await shutdown();
  }
});

test("an isolated executor cannot apply a patch outside Git", async () => {
  const { host, configure, jobs, shutdown, workspace } = await openWorkspace({
    hasRepository: false,
  });
  try {
    configure("project", { mode: "isolated" });
    expect(await host.core.send("Create project file")).toBe(false);
    expect(jobs[0].readOnly).toBe(true);
    expect(host.core.notice).toContain("Editing is disabled");
    expect(await Bun.file(join(workspace, "new.txt")).exists()).toBe(false);
  } finally {
    await shutdown();
  }
});

test("an invalid Git file or a nested folder still blocks isolated edits", async () => {
  const { directory, repo, cleanup } = await fixture();
  const signal = new AbortController().signal;
  try {
    const nested = join(repo, "nested");
    await mkdir(nested);
    await expect(
      snapshotFiles(nested, signal, { editing: true }),
    ).rejects.toThrow(t("execution.needsProjectRoot"));
    await writeFile(join(directory, ".git"), "invalid");
    await expect(
      snapshotFiles(directory, signal, { editing: true }),
    ).rejects.toThrow("invalid gitfile");
  } finally {
    await cleanup();
  }
});

test("moving a project changes its space limits and live view permission", async () => {
  const { host, configure, workspace, shutdown } = await openWorkspace();
  try {
    configure("global", { cpu: 8 });
    configure("project", { cpu: 4, live: true });
    const spaceId = await host.handlers.spaceSave({
      name: "Team",
      icon: "Star",
      color: "green",
    });
    const move = (destination: string) =>
      host.handlers.projectMoveToSpace({
        path: workspace,
        spaceId: destination,
      });
    await move(spaceId);
    configure("space", { cpu: 2, live: false });
    expect(host.snapshot().execution?.effective.cpu).toBe(2);
    expect(browserPolicyKey(host.core)).toBeUndefined();
    await move("default");
    expect(host.snapshot().execution?.effective.cpu).toBe(4);
    expect(browserPolicyKey(host.core)).toBe("auto");
    await move(spaceId);
    expect(host.snapshot().execution?.effective.live).toBe(false);
  } finally {
    await shutdown();
  }
});

test("switching policy replaces a running principal session and enforces the global ceiling", async () => {
  const { host, native, configure, jobs, shutdown } = await openWorkspace();
  try {
    await host.core.send("Standard");
    expect(jobs).toHaveLength(0);
    const prior = native.codex.sessions.length;
    configure("global", { mode: "isolated", cpu: 2, internet: false });
    configure("project", { cpu: 8, internet: true });
    expect(host.snapshot().execution?.effective).toMatchObject({
      mode: "isolated",
      cpu: 2,
      internet: false,
    });
    await host.core.send("Isolate this");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].limits).toMatchObject({
      cpu: 2,
      memoryMiB: null,
      diskGiB: null,
      internet: false,
      credentials: false,
    });
    expect(jobs[0].prompt).toContain("Isolate this");
    expect(native.codex.sessions.length).toBe(prior);
    configure("global", {});
    await host.core.send("Standard again");
    expect(jobs).toHaveLength(1);
  } finally {
    await shutdown();
  }
});

test("auto routes an isolated delegate without starting its local CLI", async () => {
  const { host, native, configure, jobs, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "auto", target: "local" });
    const principal = host.core.main.id;
    const task = await host.core.spawn(principal, {
      engine: "claude",
      prompt: "Inspect",
      editing: false,
      isolated: true,
    });
    const finished = await host.core.waitTask(principal, task.id);
    expect(finished.state).toBe("completed");
    expect(jobs[0]).toMatchObject({ engine: "claude", readOnly: true });
    expect(native.claude.sessions).toHaveLength(0);
  } finally {
    await shutdown();
  }
});

test("tracked and new project files travel without ignored or protected ones, and stale patches are rejected", async () => {
  const { repo, cleanup } = await fixture();
  const signal = new AbortController().signal;
  try {
    await writeFile(join(repo, ".env"), "secret");
    await symlink(".env", join(repo, "link"));
    await git(repo, ["add", ".env", "link"]);
    const ignored = (await readFile(join(repo, ".gitignore"), "utf8"))
      .trim()
      .split("\n")[0]!
      .replaceAll("/", "");
    await mkdir(join(repo, ignored), { recursive: true });
    await writeFile(join(repo, ignored, "private.txt"), "private");
    await writeFile(join(repo, "new.txt"), "draft");
    await writeFile(join(repo, "server.key"), "private");
    await writeFile(join(repo, "large.bin"), Buffer.alloc(2 * 1024 * 1024));
    await symlink("/etc/hostname", join(repo, "outside"));
    await mkdir(join(repo, ".codebun-attachments"));
    await writeFile(
      join(repo, ".codebun-attachments/1-tracked.txt"),
      "project file",
    );
    await git(repo, ["add", ".codebun-attachments/1-tracked.txt"]);
    await writeFile(
      join(repo, ".codebun-attachments/draft.txt"),
      "project file",
    );
    await writeFile(join(repo, "__proto__"), "project file");
    const snapshot = await snapshotFiles(repo, signal);
    if (!snapshot) throw new Error("Expected a Git snapshot");
    const { files, omitted } = snapshot;
    expect(Object.keys(files).sort()).toEqual([
      ".gitignore",
      "main.txt",
      "new.txt",
    ]);
    expect(omitted.sort()).toEqual([
      "__proto__",
      "large.bin",
      "outside",
      "server.key",
    ]);
    const patch =
      "--- a/main.txt\n+++ b/main.txt\n@@ -1,3 +1,3 @@\n-first\n+changed\n second\n third\n";
    await applyIsolatedPatch(repo, files, patch, signal);
    expect(await readFile(join(repo, "main.txt"), "utf8")).toStartWith(
      "changed",
    );
    await expect(
      applyIsolatedPatch(repo, files, patch, signal),
    ).rejects.toThrow(t("execution.projectChanged"));
    await expect(
      applyIsolatedPatch(
        repo,
        files,
        patch.replaceAll("main.txt", ".env"),
        signal,
      ),
    ).rejects.toThrow(t("execution.patchUnsupported"));
  } finally {
    await cleanup();
  }
});

test("the next isolated turn receives conversation context and the file created by the previous turn", async () => {
  const { host, configure, jobs, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "isolated" });
    await host.core.send("Create project file PINEAPPLE");
    await host.core.send("What was the word?");
    expect(jobs[1].prompt).toContain("PINEAPPLE");
    expect(jobs[1].files["new.txt"]).toBe(
      Buffer.from("hello\n").toString("base64"),
    );
  } finally {
    await shutdown();
  }
});

test("an isolated reviewer sees its delegate's new file", async () => {
  const { host, configure, jobs, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "auto" });
    const root = host.core.conversation.workspace.folders[0]!.path;
    const principal = host.core.main.id;
    const task = await host.core.spawn(principal, {
      engine: "claude",
      prompt: "Create project file",
      editing: true,
      isolated: true,
    });
    const finished = await host.core.waitTask(principal, task.id);
    expect(finished.state).toBe("completed");
    expect(finished.changeSet?.patch).toContain("new.txt");
    await expect(readFile(join(root, "new.txt"))).rejects.toThrow();
    const review = await host.core.requestReview({ taskId: task.id });
    await host.core.waitTask(principal, review.id);
    expect(review.isolated).toBe(true);
    expect(jobs[1].readOnly).toBe(true);
    expect(jobs[1].files["new.txt"]).toBe(
      Buffer.from("hello\n").toString("base64"),
    );
  } finally {
    await shutdown();
  }
});

test("a file attached by the user travels with the isolated turn, but a path cited by anyone else does not", async () => {
  const { host, configure, jobs, shutdown, workspace } = await openWorkspace();
  const attached = join(workspace, "..", "capture.png");
  const unattached = join(workspace, "..", "private.txt");
  try {
    configure("project", { mode: "isolated" });
    await writeFile(attached, "image");
    await writeFile(unattached, "private");
    const attachment = (path: string) => ({
      id: path,
      kind: "file" as const,
      name: "file",
      path,
    });
    host.handlers.submit({ text: "Look", attachments: [attachment(attached)] });
    await until(() => jobs.length === 1 && !host.core.main.busy);
    expect(jobs[0].files[".codebun-attachments/1-capture.png"]).toBe(
      Buffer.from("image").toString("base64"),
    );
    expect(jobs[0].prompt).toContain(
      `${JSON.stringify(attached)}: ".codebun-attachments/1-capture.png"`,
    );
    await host.core.send(
      composeMessage("Approved plan", [attachment(unattached)]),
    );
    expect(JSON.stringify(jobs[1].files)).not.toContain(
      Buffer.from("private").toString("base64"),
    );
    host.core.queuedMessages.push({
      id: "removed",
      text: "Later",
      attachments: [attachment(unattached)],
    });
    host.core.removeQueuedMessage("removed");
    await host.core.send(`Read ${unattached}`);
    expect(JSON.stringify(jobs[2].files)).not.toContain(
      Buffer.from("private").toString("base64"),
    );
    const queued = join(workspace, "..", "notes.txt");
    await writeFile(queued, "notes");
    host.core.queuedMessages.push({
      id: "delivered",
      text: "Later",
      attachments: [attachment(queued)],
    });
    await host.core.resumeQueue();
    await host.core.send(`Compare with ${queued}.bak`);
    await host.core.send(`Now read ${queued}.`);
    const carriesNotes = (job: ExecutionJob) =>
      Object.values(job.files).includes(
        Buffer.from("notes").toString("base64"),
      );
    expect(jobs.slice(3).map(carriesNotes)).toEqual([false, false, true]);
  } finally {
    await shutdown();
  }
});

test("protected files never travel as attachments, and the patch cannot bring the copies back", async () => {
  const { repo, directory, cleanup } = await fixture();
  const signal = new AbortController().signal;
  try {
    const quoted = join(directory, 'with "quotes".txt');
    const secrets = [
      join(directory, ".env"),
      join(directory, ".aws/config"),
      join(directory, "id_rsa"),
    ];
    await mkdir(join(directory, ".aws"));
    for (const path of [quoted, ...secrets]) await writeFile(path, "contents");
    const link = join(directory, "notes.txt");
    await symlink(secrets[0]!, link);
    const swapped = join(directory, "swapped.txt");
    await symlink(quoted, swapped);
    const files: Record<string, string> = {};
    const copies = await addAttachments(
      files,
      [quoted, ...secrets, link, swapped],
      repo,
    );
    expect(Object.keys(files)).toEqual([
      '.codebun-attachments/1-with "quotes".txt',
    ]);
    expect([...copies.values()].filter(Boolean)).toHaveLength(1);
    const addition = (path: string) =>
      `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+made\n`;
    const patch =
      addition(".codebun-attachments/extra/made.txt") + addition("made.txt");
    await applyIsolatedPatch(repo, files, patch, signal);
    expect(await Bun.file(join(repo, "made.txt")).text()).toBe("made\n");
    expect(
      await Bun.file(
        join(repo, ".codebun-attachments/extra/made.txt"),
      ).exists(),
    ).toBe(false);
    await applyIsolatedPatch(
      repo,
      files,
      addition(".codebun-attachments/only.txt"),
      signal,
    );
    expect(
      await Bun.file(join(repo, ".codebun-attachments/only.txt")).exists(),
    ).toBe(false);
  } finally {
    await cleanup();
  }
});

test("an installation keeps checking internet access after its session closes", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "isolated" });
    await host.core.send("Start");
    const expected = environmentContext(host.core, undefined);
    const permission = installationContext(host.core.store.path, expected);
    const first = host.core;
    await host.handlers.sessionNew(undefined);
    await until(() => host.core !== first && first.closing);
    await first.shutdown();
    expect(() => first.store.conversation(expected.conversationId)).toThrow();
    expect(permission()).toEqual(expected);
    configure("project", { mode: "isolated", internet: false });
    expect(permission().internet).toBe(false);
  } finally {
    await shutdown();
  }
});

test("an extra agent account runs with the account of the isolated environment", async () => {
  const { host, configure, jobs, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "isolated" });
    const account = `claude@${"a".repeat(32)}` as const;
    const root = host.core.conversation.workspace.folders[0]!.path;
    const options = {
      actorId: host.core.main.id,
      cwd: root,
      originCwd: root,
      roots: [],
      mode: "code" as const,
      instructions: "",
    };
    const session = await host.plugins.execution!(account, options).open!(
      options,
      {
        emit() {},
        ask: async () => ({ allow: false }),
      },
    );
    await session.turn("Inspect");
    expect(jobs[0].engine).toBe("claude");
  } finally {
    await shutdown();
  }
});

test("missing executor settings reach chat as a system notice without changing isolation", async () => {
  const { host, configure, shutdown, workspace } = await openWorkspace();
  try {
    expect(() => host.handlers.inspectLocalExecutor(undefined)).toThrow(
      t("execution.notSelected"),
    );
    configure("project", { mode: "isolated", target: "local" });
    const directory = join(workspace, "missing-configuration");
    attachExecutionPolicy(host.core, host.plugins, (_, job, signal) =>
      runIsolatedJob(job, directory, signal),
    );
    expect(await host.core.send("Continue in isolation")).toBe(false);
    const rows = host.core.store.transcript(host.core.conversation.id);
    const error = rows.find((row) => row.text.includes("executor.json"));
    expect(error?.text).toBe(
      `Execução isolada não configurada: não foi possível ler ${join(directory, "executor.json")}`,
    );
    expect(error?.role).toBe("system");
    expect(error?.sender).toBeUndefined();
    expect(host.snapshot().execution?.effective.mode).toBe("isolated");
  } finally {
    await shutdown();
  }
});

test("an isolated delegate can open recovery for its own engine through the main chat", async () => {
  const { host, configure, shutdown, workspace } = await openWorkspace();
  try {
    configure("project", { mode: "auto", target: "local" });
    const directory = join(workspace, "missing-configuration");
    attachExecutionPolicy(host.core, host.plugins, (_, job, signal) =>
      runIsolatedJob(job, directory, signal),
    );
    const principal = host.core.main.id;
    const task = await host.core.spawn(principal, {
      engine: "claude",
      prompt: "Read project",
      isolated: true,
    });
    const finished = await host.core.waitTask(principal, task.id);
    expect(finished.state).toBe("failed");
    const rows = host.core.store.transcript(host.core.conversation.id);
    const notice = rows.find((row) =>
      row.text.startsWith("[codebun:executor:delegate] "),
    );
    expect(notice?.role).toBe("system");
    expect(notice?.actorId).toBe(principal);
    expect(notice?.engine).toBe("claude");
    expect(notice?.sender).toBeUndefined();
  } finally {
    await shutdown();
  }
});

test("hybrid can keep the lead local and isolate every delegate without an agent opt-in", async () => {
  const { host, native, configure, jobs, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "auto",
      target: "local",
      isolateDelegates: true,
    });
    expect(await host.core.send("Coordinate")).toBe(true);
    expect(jobs).toHaveLength(0);
    const principal = host.core.main.id;
    const task = await host.core.spawn(principal, {
      engine: "claude",
      prompt: "Inspect",
      editing: false,
      isolated: false,
    });
    expect((await host.core.waitTask(principal, task.id)).state).toBe(
      "completed",
    );
    expect(jobs).toHaveLength(1);
    expect(native.claude.sessions).toHaveLength(0);
    configure("project", { mode: "standard", isolateDelegates: true });
    expect(host.core.executionMode?.("delegate")).toBe("standard");
  } finally {
    await shutdown();
  }
});

test("hybrid with every delegate isolated disables the standard live browser", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "standard",
      target: "local",
      live: true,
    });
    expect(browserPolicyKey(host.core)).toBe("local");
    configure("project", {
      mode: "auto",
      target: "local",
      isolateDelegates: false,
      live: true,
    });
    expect(browserPolicyKey(host.core)).toBe("local");
    configure("project", {
      mode: "auto",
      target: "local",
      isolateDelegates: true,
      live: true,
    });
    expect(browserPolicyKey(host.core)).toBeUndefined();
    configure("project", { mode: "isolated", target: "local", live: true });
    expect(browserPolicyKey(host.core)).toBeUndefined();
  } finally {
    await shutdown();
  }
});

test("the isolated lead and delegates expose separate read-only screens only during the turn", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  const { core, handlers } = host;
  core.taskBrowsers?.dispose();
  core.taskBrowsers = new LiveTaskBrowsers(
    core,
    undefined,
    (target) => new TestDesktop(target),
  );
  const displays: (string | undefined)[] = [];
  const frames: BrowserFrame[] = [];
  const exposed: boolean[] = [];
  const conversationId = core.conversation.id;
  attachExecutionPolicy(core, host.plugins, async (_, job) => {
    const taskId =
      job.engine === core.main.engine ? core.main.id : core.tasks.at(-1)!.id;
    const snapshot = host.snapshot();
    exposed.push(
      !!(taskId === core.main.id
        ? snapshot.principal.liveDesktop
        : snapshot.tasks.find((task) => task.id === taskId)?.liveBrowser),
    );
    displays.push(job.displayId);
    frames.push(await handlers.agentLiveFrame({ conversationId, taskId }));
    return { text: "Done" };
  });
  try {
    configure("project", { mode: "isolated", live: true });
    await core.send("Test the lead");
    expect(host.snapshot().principal.liveDesktop).toBeUndefined();
    configure("project", { mode: "auto", live: true });
    const task = await core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Test the delegate",
      editing: false,
      isolated: true,
    });
    await core.waitTask(core.main.id, task.id);
    expect(
      await handlers.agentLiveFrame({ conversationId, taskId: task.id }),
    ).toEqual({ state: "closed" });
    configure("global", { live: false });
    configure("project", { mode: "isolated", live: true });
    await core.send("Test no screen");
    expect(exposed).toEqual([true, true, false]);
    expect(displays[0]).toBeString();
    expect(displays[1]).not.toBe(displays[0]);
    expect(displays[2]).toBeUndefined();
    for (const index of [0, 1])
      expect(frames[index]).toMatchObject({
        state: "live",
        controlled: false,
        desktop: true,
        streamId: displays[index],
      });
    expect(frames[2]).toEqual({ state: "closed" });
  } finally {
    await shutdown();
  }
});

class TestDesktop extends IsolatedDesktop {
  override async frame(): Promise<BrowserFrame> {
    return {
      state: "live",
      streamId: this.id,
      sequence: 1,
      width: 1024,
      height: 640,
      desktop: true,
      controlled: false,
      remote: false,
    };
  }
}

test("a private display rejects control and discards frames in flight when viewing is disabled", async () => {
  const { host, configure, shutdown } = await openWorkspace();
  const { core } = host;
  const display = new TestDesktop("builder");
  core.taskBrowsers?.dispose();
  const browsers = new LiveTaskBrowsers(core, undefined, () => display);
  core.taskBrowsers = browsers;
  const target = { conversationId: core.conversation.id, taskId: core.main.id };
  const responses: BrowserFrame[] = [];
  let controlDenied = false;
  attachExecutionPolicy(core, host.plugins, async () => {
    responses.push(
      await browsers.frame({ ...target, conversationId: "another" }),
    );
    controlDenied = await browsers
      .control({ ...target, streamId: display.id, enabled: true })
      .then(
        () => false,
        () => true,
      );
    const pending = browsers.frame(target);
    configure("global", { live: false });
    responses.push(await pending);
    configure("global", { live: true });
    responses.push(await browsers.frame(target));
    return { text: "Done" };
  });
  try {
    configure("project", { mode: "isolated", live: true, target: "local" });
    await core.send("Watch this turn");
    expect(controlDenied).toBe(true);
    expect(responses).toEqual([
      { state: "closed" },
      { state: "closed" },
      { state: "closed" },
    ]);
  } finally {
    await shutdown();
  }
});

test("hybrid distributes delegates across enabled machines and the local CLI", async () => {
  const { host, configure, native, targets, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "auto",
      remoteTargets: ["runner", "builder"],
    });
    await host.core.send("Coordinate");
    expect(targets).toEqual([]);
    for (const prompt of ["First", "Second", "Third"]) {
      const task = await host.core.spawn(host.core.main.id, {
        engine: "claude",
        prompt,
      });
      const finished = await host.core.waitTask(host.core.main.id, task.id);
      expect(finished.state).toBe("completed");
    }
    expect(targets).toEqual(["runner", "builder"]);
    expect(native.claude.sessions).toHaveLength(1);
  } finally {
    await shutdown();
  }
});

test("dedicated refuses missing and unselected machines without opening a local session", async () => {
  const { host, configure, native, targets, shutdown } = await openWorkspace();
  try {
    for (const remoteTargets of [[], ["builder"]]) {
      attachPolicy(
        host.core,
        host.plugins,
        async (target) => {
          targets.push(target);
          return { text: "" };
        },
        () => [],
      );
      configure("project", { mode: "isolated", remoteTargets });
      expect(await host.core.send("Use the remote")).toBe(false);
    }
    expect(native.codex.sessions).toHaveLength(0);
    expect(targets).toEqual([]);
  } finally {
    await shutdown();
  }
});

test("dedicated keeps the lead and all delegates on selected remotes", async () => {
  const { host, configure, native, targets, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "isolated", remoteTargets: ["runner"] });
    expect(await host.core.send("Coordinate")).toBe(true);
    const task = await host.core.spawn(host.core.main.id, {
      engine: "claude",
      prompt: "Inspect",
    });
    await host.core.waitTask(host.core.main.id, task.id);
    expect(targets).toEqual(["runner", "runner"]);
    expect(native.claude.sessions).toHaveLength(0);
    expect(native.codex.sessions).toHaveLength(0);
  } finally {
    await shutdown();
  }
});

test("a failed SSH task is refused when an agent repeats it, so no project copy leaves this computer", async () => {
  const { host, configure, targets, shutdown } = await openWorkspace();
  try {
    configure("project", {
      mode: "auto",
      remoteTargets: ["runner"],
      credentials: true,
    });
    await host.core.send("Coordinate");
    const sshTask = await host.core.spawn(
      host.core.main.id,
      {
        engine: "claude",
        prompt: "Restart the service",
        isolated: true,
        fresh: true,
        editing: true,
      },
      { executionTarget: "runner", sshDirectory: "/srv/app" },
    );
    expect(
      (await host.core.waitTask(host.core.main.id, sshTask.id)).state,
    ).toBe("failed");
    await expect(
      host.core.spawn(host.core.main.id, {
        engine: "claude",
        prompt: "Try again",
        retryOf: sshTask.id,
      }),
    ).rejects.toThrow(t("execution.sshRepeat"));
    expect(targets).toEqual([]);
  } finally {
    await shutdown();
  }
});

test("hybrid keeps a reviewer on this computer, where the diff it reads is", () => {
  const reviewer = {
    id: "review",
    engine: "claude",
    review: { reviewTarget: "local" },
  } as Task;
  const hybrid = { ...defaultExecutionSettings, remoteTargets: ["runner"] };
  expect(
    selectDelegateTarget(reviewer, hybrid, remoteMachines(), []),
  ).toBeUndefined();
  expect(
    selectDelegateTarget(
      { ...reviewer, review: undefined },
      hybrid,
      remoteMachines(),
      [],
    ),
  ).toBe("runner");
  expect(
    selectDelegateTarget(
      reviewer,
      { ...hybrid, mode: "isolated" },
      remoteMachines(),
      [],
    ),
  ).toBe("runner");
});

test("an enabled SSH machine is ready only with internet, credentials and an account for the agent", async () => {
  const sshMachines = [
    {
      id: "runner",
      name: "Runner",
      kind: "ssh" as const,
      accounts: ["claude"],
    },
  ];
  const enabled = { ...defaultExecutionSettings, remoteTargets: ["runner"] };
  expect(eligibleRemotes(enabled, sshMachines, "claude")).toEqual([]);
  expect(
    eligibleRemotes({ ...enabled, credentials: true }, sshMachines, "claude"),
  ).toEqual(["runner"]);
  expect(
    eligibleRemotes({ ...enabled, credentials: true }, sshMachines, "codex"),
  ).toEqual([]);
  const { host, configure, shutdown } = await openWorkspace();
  try {
    configure("project", { mode: "auto", remoteTargets: ["runner"] });
    expect(host.snapshot().execution!.readyTargets).toEqual([]);
  } finally {
    await shutdown();
  }
});

test("the dedicated principal delegates through its own envelope, waits and receives a report", async () => {
  const { host, configure, shutdown, native } = await openWorkspace();
  try {
    configure("project", { mode: "isolated" });
    const requests: string[] = [];
    attachExecutionPolicy(host.core, host.plugins, async (target, job) => {
      requests.push(target);
      const nonce = /Envelope: \{"codebun":"([a-f0-9-]+)"/.exec(
        job.prompt,
      )?.[1];
      if (!nonce) return { text: "reviewed file" };
      if (job.prompt.includes("Delegate reports"))
        return { text: "coordinated" };
      return {
        text: JSON.stringify({
          codebun: nonce,
          request: {
            action: "delegate",
            tasks: [{ prompt: "read a file", task: "quick" }],
          },
        }),
      };
    });
    await host.core.send("Coordinate this");
    expect(requests).toEqual(["builder", "builder", "builder"]);
    expect(host.core.tasks).toHaveLength(1);
    expect(host.core.tasks[0]).toMatchObject({
      state: "completed",
      result: "reviewed file",
      machineName: "Build",
      executionTarget: "builder",
    });
    expect(host.core.tasks[0]?.transferBytes).toBeGreaterThan(0);
    expect(native.claude.sessions).toHaveLength(0);
  } finally {
    await shutdown();
  }
});

test("a preflight failure can redirect only to another enabled remote supporting the engine", async () => {
  const { host, configure, shutdown, native } = await openWorkspace();
  try {
    configure("project", {
      mode: "isolated",
      remoteTargets: ["builder", "runner"],
    });
    const targets: string[] = [];
    let ready = true;
    attachPolicy(
      host.core,
      host.plugins,
      async (target) => {
        targets.push(target);
        return { text: "completed remotely" };
      },
      () =>
        remoteMachines().map((machine) => ({
          ...machine,
          health: {
            status: machine.id === "builder" && !ready ? "offline" : "online",
            checkedAt: Date.now(),
            latencyMs: 1,
            engines: ["claude"],
          },
        })),
    );
    const previous = host.core.delegateTarget!;
    host.core.delegateTarget = (task) => {
      const target = previous(task);
      ready = false;
      return target;
    };
    const task = await host.core.spawn(host.core.main.id, {
      prompt: "run",
      engine: "claude",
    });
    const finished = await host.core.waitTask(host.core.main.id, task.id);
    expect(finished.state).toBe("completed");
    expect(finished.placementReason).toBe("rerouted");
    expect(targets).toEqual(["runner"]);
    expect(native.claude.sessions).toHaveLength(0);
  } finally {
    await shutdown();
  }
});

test("a recipe needs user approval, and an old worker cannot pass without the expected checks", async () => {
  const { host, workspace, configure, jobs, shutdown } = await openWorkspace();
  try {
    await mkdir(join(workspace, ".codebun"));
    await writeFile(
      join(workspace, ".codebun/recipe.json"),
      JSON.stringify({ tools: ["git"], verify: [["git", "diff", "--check"]] }),
    );
    configure("project", { mode: "isolated" });
    const { projectId, spaceId, conversationId, recipe } =
      host.snapshot().execution!;
    expect(recipe?.enabled).toBe(false);
    host.handlers.setExecutionSettings({
      scope: "project",
      projectId,
      spaceId,
      conversationId,
      settings: {},
      recipeApproval: recipe!.fingerprint,
    });
    const task = await host.core.spawn(host.core.main.id, {
      prompt: "edit",
      editing: true,
      engine: "claude",
    });
    const finished = await host.core.waitTask(host.core.main.id, task.id);
    expect(finished.state).toBe("failed");
    expect(jobs[0]?.recipe?.verify).toEqual([["git", "diff", "--check"]]);
    expect(finished.error).toContain(t("execution.recipeFailed"));
  } finally {
    await shutdown();
  }
});

test("pending sessions include a blocked goal and exclude the currently open session", async () => {
  const { host, shutdown } = await openWorkspace();
  try {
    const current = host.core.conversation;
    const other = {
      ...current,
      id: crypto.randomUUID(),
      title: "Needs confirmation",
      goal: {
        objective: "confirm",
        status: "blocked" as const,
        evidence: "waiting",
        turns: 1,
        startedAt: new Date().toISOString(),
      },
    };
    host.core.store.saveConversation(other);
    const pending = await host.handlers.pendingSessions(undefined);
    expect(pending.map((session) => session.id)).toContain(other.id);
    expect(pending.map((session) => session.id)).not.toContain(current.id);
  } finally {
    await shutdown();
  }
});

test("a dedicated Goal completes only from the approved checks in its isolated reply", async () => {
  const { host, workspace, configure, shutdown } = await openWorkspace();
  try {
    await mkdir(join(workspace, ".codebun"));
    await writeFile(
      join(workspace, ".codebun/recipe.json"),
      JSON.stringify({
        goal: {
          checks: [["git", "diff", "--check"]],
          maxTurns: 3,
          maxCostUsd: 1,
        },
      }),
    );
    configure("project", { mode: "isolated" });
    const { projectId, spaceId, conversationId, recipe } =
      host.snapshot().execution!;
    host.handlers.setExecutionSettings({
      scope: "project",
      projectId,
      spaceId,
      conversationId,
      settings: {},
      recipeApproval: recipe!.fingerprint,
    });
    await host.core.configure({ mode: "goal" });
    attachExecutionPolicy(host.core, host.plugins, async (_target, job) => {
      const nonce = /Envelope: \{"codebun":"([a-f0-9-]+)"/.exec(
        job.prompt,
      )?.[1];
      if (!nonce) throw new Error("Missing principal nonce");
      expect(job.recipe?.verify).toEqual([]);
      expect(job.completion).toEqual({
        nonce,
        checks: [["git", "diff", "--check"]],
      });
      if (!job.prompt.includes("Steps saved:"))
        return {
          text: JSON.stringify({
            codebun: nonce,
            request: {
              action: "steps",
              steps: [{ title: "Check", status: "done" }],
            },
          }),
          checks: [],
        };
      return {
        text: JSON.stringify({
          codebun: nonce,
          request: { action: "complete", evidence: "git diff --check passed" },
        }),
        usage: {
          inputTokens: 40,
          cacheReadTokens: 20,
          outputTokens: 5,
          costUsd: 0.01,
        },
        checks: [
          {
            origin: "remote",
            command: "git diff --check",
            passed: true,
            kind: "custom",
          },
        ],
      };
    });
    await host.core.send("verify");
    expect(host.core.goalStatus()).toMatchObject({
      status: "complete",
      attempts: 1,
      turns: 2,
      tokens: 45,
      costUsd: 0.01,
      checks: [{ passed: true, origin: "remote" }],
    });
  } finally {
    await shutdown();
  }
});

test("a lost remote delivery can be recovered once into its matching worktree without resubmitting", async () => {
  const { host, configure, shutdown, workspace } = await openWorkspace();
  try {
    configure("project", { mode: "isolated" });
    const machines = () => [
      {
        id: "builder",
        name: "Build",
        health: {
          status: "online" as const,
          checkedAt: Date.now(),
          latencyMs: 1,
          recovery: true,
        },
      },
    ];
    const requests: string[] = [];
    attachPolicy(
      host.core,
      host.plugins,
      async (_target, job) => {
        requests.push(job.receipt!);
        throw new OutcomeUnknownError("lost response");
      },
      machines,
    );
    const task = await host.core.spawn(host.core.main.id, {
      task: "implement",
      editing: true,
      prompt: "add file",
    });
    const lost = await host.core.waitTask(host.core.main.id, task.id);
    expect(lost.state).toBe("unknown");
    expect(lost.recoveryId).toBe(requests[0]);
    const recoveredChecks = [
      {
        origin: "remote" as const,
        command: "test -e absent",
        passed: false,
        kind: "custom" as const,
      },
    ];
    const access = {
      machines,
      retrieve: async (target: string, receipt: string) => {
        expect(target).toBe("builder");
        expect(receipt).toBe(requests[0]);
        return {
          text: "created",
          checks: recoveredChecks,
          patch:
            "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n",
        };
      },
    };
    await expect(
      recoverDelivery(host.core, task.id, { ...access, machines: () => [] }),
    ).rejects.toThrow();
    await recoverDelivery(host.core, task.id, access);
    const recovered = host.core.taskList.get(task.id)!;
    expect(recovered.state).toBe("completed");
    expect(recovered.changeSet?.patch).toContain("+hello");
    expect(recovered.outcome).toMatchObject({
      verdict: "failure",
      checks: recoveredChecks,
    });
    expect(await Bun.file(join(workspace, "new.txt")).exists()).toBeFalse();
    expect(recovered.history?.at(-1)?.reason).toBe("recovered");
    await expect(recoverDelivery(host.core, task.id, access)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  } finally {
    await shutdown();
  }
});
