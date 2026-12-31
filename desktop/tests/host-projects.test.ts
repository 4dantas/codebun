import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createCheckpoint } from "../../src/adapters/workspace/git-checkpoints";
import { identity } from "../../src/adapters/workspace/load";
import { git } from "../../src/adapters/process/process";
import type { Task } from "../../src/domain/types";
import { setCoreLocale, t } from "../../src/i18n/core";
import { Store } from "../../src/adapters/storage/store";
import { fakeAdapters, fixture } from "../../tests/helpers";
import { Host } from "../src/host/host";
import type { HostOptions } from "../src/host/ports/host-ports";
import { newWindowIntent } from "../src/host/windows/window";
import { createTerminals } from "../src/host/workspace/terminals";

async function setup(seed?: (store: Store) => void) {
  const harness = await fixture();
  const statePath = join(harness.directory, "state/db");
  if (seed) {
    const store = new Store(statePath);
    seed(store);
    store.close();
  }
  const manifest = join(harness.directory, "other.code-workspace");
  let pickedFolder: string | undefined;
  const openedWindows: [string | undefined, string | undefined][] = [];
  const options: HostOptions = {
    version: "test",
    invocation: { command: "true", args: [] },
    emit: () => {},
    pickFolder: async () => pickedFolder,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
    newWindow: (path, resume) => {
      openedWindows.push([path, resume]);
    },
    notifications: { publish: () => {} },
    terminals: (onData, onChange) => {
      const terminals = createTerminals(onData, onChange);
      terminals.open = () => {
        throw new Error("Refusing to run a terminal from a test");
      };
      return terminals;
    },
    statePath,
    native: fakeAdapters(),
    workspace: harness.repo,
    loginCommand: () => ({ command: "true", args: [] }),
    rtk: { executable: null, home: join(harness.directory, "home") },
  };
  const host = new Host(options);
  process.env.LC_ALL = "pt_BR.UTF-8";
  await host.start();
  await writeFile(manifest, '{"folders":[{"path":"repo"}]}');
  const done = async () => {
    setCoreLocale("pt");
    await host.shutdown();
    await harness.cleanup();
  };
  const pickFolder = (path: string | undefined) => {
    pickedFolder = path;
  };
  return { host, repo: harness.repo, manifest, done, pickFolder, openedWindows, options };
}

const projects = (host: Host) => host.snapshot().projects;

test("opening a workspace adds its project once and archiving is undone by reopening", async () => {
  const { host, repo, manifest, done } = await setup();
  try {
    expect(projects(host)).toEqual([
      {
        path: repo,
        workspaceId: identity(repo),
        name: "repo",
        archived: false,
        current: true,
      },
    ]);
    await host.handlers.workspaceOpen({ path: manifest });
    await host.handlers.workspaceOpen({ path: repo });
    await host.handlers.workspaceOpen({ path: manifest });
    expect(projects(host).map((project) => project.name)).toEqual([
      "repo",
      "other",
    ]);

    await host.handlers.projectArchive({ path: repo, archived: true });
    expect(
      projects(host).map(({ name, archived }) => [name, archived]),
    ).toEqual([
      ["other", false],
      ["repo", true],
    ]);
    await host.handlers.projectArchive({ path: repo, archived: false });
    expect(projects(host)[0]).toMatchObject({ name: "repo", archived: false });

    await host.handlers.projectArchive({ path: repo, archived: true });
    await host.handlers.workspaceOpen({ path: repo });
    expect(projects(host)[0]).toMatchObject({
      name: "repo",
      archived: false,
      current: true,
    });
  } finally {
    await done();
  }
});

test("a held session blocks removal before leaving the current project", async () => {
  const { host, repo, done } = await setup();
  try {
    const original = host.core.conversation.id;
    const heldSession = crypto.randomUUID();
    const { store, conversation } = host.core;
    store.saveConversation({ ...conversation, id: heldSession, title: "Outro atendimento" });
    store.setPreference(`lease:${heldSession}`, String(process.ppid));
    await expect(Promise.resolve(host.handlers.projectRemove({ path: repo }))).rejects.toThrow("Outro atendimento");
    expect(host.core.conversation.id).toBe(original);
    expect(projects(host)).toMatchObject([{ path: repo, current: true }]);
    expect(store.sessionRows(conversation.workspace.id)).toHaveLength(2);
  } finally {
    await done();
  }
});

test("another project's sessions are listed and removed with its folders", async () => {
  const { host, repo, manifest, done } = await setup();
  try {
    await host.handlers.workspaceOpen({ path: manifest });
    const otherSession = host.core.conversation.id;
    const otherWorkspace = host.core.conversation.workspace.id;
    host.core.store.createFolder(otherWorkspace, "Pasta");
    await host.handlers.workspaceOpen({ path: repo });

    expect(
      await host.handlers.projectSessions({ path: manifest }),
    ).toMatchObject([
      { id: otherSession, current: false, heldElsewhere: false },
    ]);

    host.core.store.setPreference(`lease:${otherSession}`, String(process.ppid));
    await expect(Promise.resolve(host.handlers.projectRemove({ path: manifest }))).rejects.toThrow(
      "outra janela",
    );
    host.core.store.setPreference(`lease:${otherSession}`, "");

    const executionKey = `execution-settings:project:${otherWorkspace}`;
    const policyKey = `execution-project-policy:${otherWorkspace}`;
    host.core.store.setPreference(policyKey, "1");
    host.core.store.setPreference(executionKey, JSON.stringify({ credentials: true }));
    await host.handlers.projectRemove({ path: manifest });
    expect(host.core.store.preference(executionKey)).toBeUndefined();
    expect(host.core.store.preference(policyKey)).toBeUndefined();
    expect(host.core.store.sessionRows(otherWorkspace)).toEqual([]);
    expect(host.core.store.folders(otherWorkspace)).toEqual([]);
    expect(projects(host).map((project) => project.path)).toEqual([repo]);
    expect(await host.handlers.workspaces(undefined)).toEqual([repo]);
  } finally {
    await done();
  }
});

test("a moved project is located again with its sessions, and its old path can hold a new project", async () => {
  const { host, repo, done, pickFolder } = await setup();
  try {
    const oldPath = join(dirname(repo), "app");
    const movedPath = join(dirname(repo), "app-moved");
    await mkdir(oldPath);
    await host.handlers.workspaceOpen({ path: oldPath });
    const session = host.core.conversation.id;
    const projectId = host.core.conversation.workspace.id;
    await host.handlers.workspaceOpen({ path: repo });
    await rename(oldPath, movedPath);
    expect(projects(host).find((project) => project.path === oldPath)).toMatchObject({ missing: true });
    expect(await host.handlers.projectFolders({ path: oldPath })).toMatchObject([
      { path: oldPath, available: false, primary: true },
    ]);

    expect(await host.handlers.projectRelocate({ path: oldPath })).toBeNull();
    pickFolder(repo);
    await expect(host.handlers.projectRelocate({ path: oldPath })).rejects.toThrow("já é outro projeto");
    pickFolder(movedPath);
    expect(await host.handlers.projectRelocate({ path: oldPath })).toEqual({ path: movedPath });

    await host.handlers.projectArchive({ path: movedPath, archived: true });
    await host.handlers.projectArchive({ path: movedPath, archived: false });
    const relocated = projects(host).find((project) => project.path === movedPath);
    expect(relocated).toMatchObject({ workspaceId: projectId, name: "app-moved" });
    expect(relocated?.missing).toBeUndefined();
    expect(await host.handlers.workspaces(undefined)).toEqual([repo, movedPath]);
    expect(await host.handlers.projectSessions({ path: movedPath })).toMatchObject([{ id: session }]);

    await host.handlers.sessionOpen({ id: session });
    expect(host.core.conversation).toMatchObject({
      id: session,
      workspace: { id: projectId, folders: [{ path: movedPath, available: true }] },
    });

    await mkdir(oldPath);
    await host.handlers.workspaceOpen({ path: oldPath });
    expect(host.core.conversation.workspace.id).not.toBe(projectId);
    await host.handlers.workspaceOpen({ path: movedPath });
    expect(host.core.conversation.workspace.id).toBe(projectId);
    await host.handlers.workspaceOpen({ path: oldPath });
    expect(await host.handlers.projectSessions({ path: movedPath })).toMatchObject([{ id: session }]);
    const staleProject = { path: oldPath, workspaceId: projectId };
    const replacement = host.core.conversation.id;
    await expect(Promise.resolve(host.handlers.projectRemove(staleProject))).rejects.toThrow("Projeto não encontrado");
    await expect(Promise.resolve(host.handlers.projectArchive({ ...staleProject, archived: true }))).rejects.toThrow("Projeto não encontrado");
    expect(host.core.conversation.id).toBe(replacement);
    await host.handlers.workspaceOpen({ path: movedPath });
    host.core.store.setPreference(`github:root:${projectId}:root`, '{"mode":"system"}');
    await host.handlers.projectRemove({ path: movedPath, workspaceId: projectId });
    expect(host.core.store.preference(`github:root:${projectId}:root`)).toBeUndefined();
    expect(host.core.store.conversation(session)).toBeUndefined();
    expect(host.core.store.conversation(replacement)).toBeDefined();
    expect(projects(host).map((project) => project.path)).toEqual([repo, oldPath]);
  } finally {
    await done();
  }
});

test("an invalid saved project list starts empty", async () => {
  const { host, repo, done } = await setup((store) =>
    store.setPreference("desktop:projects", "{not json"),
  );
  try {
    expect(projects(host).map((project) => project.path)).toEqual([repo]);
  } finally {
    await done();
  }
});

const personalSpace = { name: "Pessoal", icon: "Star", color: "green" };

test("dropping a workspace moves it to the target position and persists without switching sessions", async () => {
  const { host, repo, manifest, options, done } = await setup();
  try {
    const { handlers } = host;
    const third = join(dirname(repo), "third");
    await mkdir(third);
    await handlers.workspaceOpen({ path: manifest });
    await handlers.workspaceOpen({ path: third });
    const activeSession = host.core.conversation.id;
    const moveTo = (path: string, target: string) => handlers.projectReorder({
      workspaceId: identity(path), targetWorkspaceId: identity(target), spaceId: "default",
    });
    await moveTo(third, repo);
    expect(projects(host).map(project => project.path)).toEqual([third, repo, manifest]);
    await moveTo(third, manifest);
    expect(projects(host).map(project => project.path)).toEqual([repo, manifest, third]);
    await moveTo(repo, third);
    expect(host.core.conversation.id).toBe(activeSession);
    expect(projects(host).find(project => project.current)?.path).toBe(third);
    await handlers.workspaceOpen({ path: repo });
    expect(projects(host).map(project => project.path)).toEqual([manifest, third, repo]);
    const reopened = new Host(options);
    try {
      await reopened.start();
      expect(projects(reopened).map(project => project.path)).toEqual([manifest, third, repo]);
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await done();
  }
});

test("reordering ignores stale drops and keeps hidden and archived projects in their slots", async () => {
  const first = { path: "/first", id: "relocated" };
  const hidden = { path: "/hidden" };
  const archived = { path: "/archived", archived: true };
  const { host, repo, done } = await setup(store => {
    store.setPreference("desktop:projects", JSON.stringify([first, hidden, archived]));
  });
  try {
    const { handlers } = host;
    const personal = await handlers.spaceSave(personalSpace);
    await handlers.projectMoveToSpace({ path: hidden.path, spaceId: personal });
    const saved = () => JSON.parse(host.core.store.preference("desktop:projects")!);
    const drop = (targetWorkspaceId: string, spaceId = "default") =>
      handlers.projectReorder({ workspaceId: first.id, targetWorkspaceId, spaceId });
    await drop(identity(hidden.path));
    await drop(identity(archived.path));
    await drop("removed");
    await drop(first.id);
    await drop(identity(repo), "all");
    expect(saved()).toEqual([first, hidden, archived, { path: repo }]);
    await drop(identity(repo));
    expect(saved()).toEqual([{ path: repo }, hidden, archived, first]);
    await handlers.spaceSelect({ id: "all" });
    await drop(identity(hidden.path), "all");
    expect(saved()).toEqual([{ path: repo }, first, archived, hidden]);
    expect(spaceOf(host, personal).workspaceIds).toEqual([identity(hidden.path)]);
  } finally {
    await done();
  }
});

test("archiving and removing the last project in a space keeps that space selected", async () => {
  const { host, repo, manifest, done } = await setup();
  try {
    const { handlers } = host;
    const personal = await handlers.spaceSave(personalSpace);
    await handlers.workspaceOpen({ path: manifest });
    await handlers.projectMoveToSpace({ path: manifest, spaceId: personal });
    const project = { path: manifest, workspaceId: host.core.conversation.workspace.id };
    await handlers.projectArchive({ ...project, archived: true });
    expect(host.snapshot().projectSpaces?.selectedId).toBe(personal);
    expect(projects(host)).toMatchObject([{ path: manifest, archived: true }]);
    await handlers.workspaceOpen({ path: manifest });
    await handlers.projectRemove(project);
    expect(host.snapshot().projectSpaces?.selectedId).toBe(personal);
    expect(projects(host)).toEqual([]);
    await handlers.spaceSelect({ id: "default" });
    expect(host.snapshot().projectSpaces?.selectedId).toBe("default");
    expect(projects(host)).toMatchObject([{ path: repo, archived: false }]);
    await handlers.workspaceOpen({ path: repo });
    expect(host.core.conversation.workspace.id).toBe(identity(repo));
  } finally {
    await done();
  }
});

test("spaces keep legacy projects, restore sessions and scope search, suggestions and recents", async () => {
  const { host, repo, manifest, done } = await setup((store) => {
    store.setPreference("desktop:projects", JSON.stringify([{ path: "/legacy", archived: true }]));
  });
  try {
    const { handlers } = host;
    const original = host.core.conversation.id;
    host.core.store.addMessage(original, "main", { role: "user", content: "consulta interna" });
    expect(host.snapshot().projectSpaces?.selectedId).toBe("default");
    expect(projects(host).find((project) => project.path === "/legacy")?.archived).toBe(true);
    const personal = await handlers.spaceSave(personalSpace);
    await handlers.workspaceOpen({ path: manifest });
    const privateSession = host.core.conversation.id;
    host.core.store.addMessage(privateSession, "main", { role: "user", content: "consulta pessoal" });
    await handlers.projectMoveToSpace({ path: manifest, spaceId: personal });
    expect(projects(host).map((project) => project.path)).toEqual([manifest]);
    expect(await handlers.workspaces(undefined)).toEqual([manifest]);
    expect((await handlers.promptContext(undefined)).history.map((message) => message.text)).toEqual(["consulta pessoal"]);
    const otherPath = join(dirname(repo), "personal-site");
    await mkdir(otherPath);
    await handlers.workspaceOpen({ path: otherPath });
    expect(host.snapshot().projectSpaces?.selectedId).toBe(personal);
    expect((await handlers.searchSessions({ query: "consulta" })).results.map((row) => row.id)).toEqual([privateSession]);
    await handlers.sessionOpen({ id: privateSession });
    await handlers.spaceSelect({ id: "default" });
    expect(host.core.conversation.id).toBe(original);
    expect((await handlers.promptContext(undefined)).history.map((entry) => entry.text)).toEqual(["consulta interna"]);
    expect(await handlers.workspaces(undefined)).toEqual([repo]);
    await handlers.spaceSelect({ id: "all" });
    expect(projects(host)).toHaveLength(4);
    expect((await handlers.searchSessions({ query: "consulta" })).total).toBe(2);
    expect((await handlers.promptContext(undefined)).history.map((entry) => entry.text)).toEqual(["consulta interna"]);
    await handlers.spaceSelect({ id: personal });
    expect(host.core.conversation.id).toBe(privateSession);
    await handlers.spaceDelete({ id: personal });
    expect(host.snapshot().projectSpaces?.selectedId).toBe("default");
    expect(projects(host)).toHaveLength(4);
    expect(host.core.conversation.id).toBe(privateSession);
  } finally {
    await done();
  }
});

test("space order, editing, cancellation and adding the first project", async () => {
  const { host, repo, manifest, pickFolder, done } = await setup();
  try {
    const { handlers } = host;
    const personal = await handlers.spaceSave(personalSpace);
    await handlers.spaceReorder({ id: personal, direction: "up" });
    await handlers.spaceSave({ ...personalSpace, id: personal, name: "Estudo", color: "red" });
    expect(host.snapshot().projectSpaces?.spaces[0]).toMatchObject({ id: personal, name: "Estudo", color: "red" });
    await handlers.spaceSelect({ id: personal });
    expect(host.snapshot().projectSpaces?.selectedId).toBe("default");
    pickFolder(repo);
    await expect(handlers.spaceSelect({ id: personal })).rejects.toThrow();
    expect(host.snapshot().projectSpaces?.selectedId).toBe("default");
    pickFolder(manifest);
    await handlers.spaceSelect({ id: personal });
    expect(projects(host).map((project) => project.path)).toEqual([manifest]);
    expect(() => handlers.spaceDelete({ id: "default" })).toThrow();
    expect(() => handlers.spaceSave({ ...personalSpace, name: " estudo " })).toThrow();
    expect(() => handlers.spaceSave({ ...personalSpace, name: "Geral" })).toThrow();
    expect(() => handlers.spaceSave({ ...personalSpace, name: " " })).toThrow();
  } finally {
    await done();
  }
});

test("suggestions filter before the history limit and keep corrections separate for a shared folder", async () => {
  const { host, manifest, done } = await setup();
  try {
    const { handlers } = host;
    const rootId = host.core.conversation.workspace.activeRootId;
    host.core.store.addMessage(host.core.conversation.id, "main", { role: "user", content: "internal prompt" });
    await handlers.recordPromptLearning({ rootId, feedback: [], corrections: [["work", "Work", 3]] });
    const personal = await handlers.spaceSave(personalSpace);
    await handlers.workspaceOpen({ path: manifest });
    await handlers.projectMoveToSpace({ path: manifest, spaceId: personal });
    expect(host.core.conversation.workspace.activeRootId).toBe(rootId);
    expect((await handlers.promptContext(undefined)).corrections).toEqual([]);
    const { store, conversation } = host.core;
    store.writeSessionChanges(() => {
      for (let index = 0; index < 501; index++)
        store.addMessage(conversation.id, "main", { role: "user", content: "personal prompt" });
    });
    await handlers.spaceSelect({ id: "default" });
    const prompts = await handlers.promptContext(undefined);
    expect(prompts.corrections).toEqual([["work", "Work", 3]]);
    expect(prompts.history).toEqual([{ text: "internal prompt", scope: "session" }]);
  } finally {
    await done();
  }
});

const spaceOf = (host: Host, id: string) => host.snapshot().projectSpaces!.spaces.find((space) => space.id === id)!;

test("a space whose projects cannot open shows them instead of asking for a folder", async () => {
  const { host, repo, manifest, done, pickFolder } = await setup();
  try {
    const { handlers } = host;
    const old = await handlers.spaceSave(personalSpace);
    await handlers.workspaceOpen({ path: manifest });
    await handlers.workspaceOpen({ path: repo });
    await handlers.projectMoveToSpace({ path: manifest, spaceId: old });
    await handlers.projectArchive({ path: manifest, archived: true });
    expect(spaceOf(host, old).canOpen).toBe(false);
    pickFolder(undefined);
    const shownSession = host.core.conversation.id;
    await handlers.spaceSelect({ id: old });
    expect(host.snapshot().projectSpaces?.selectedId).toBe(old);
    expect(projects(host).map((project) => [project.path, project.archived])).toEqual([[manifest, true]]);
    expect(host.core.conversation.id).toBe(shownSession);
    host.core.store.addMessage(shownSession, "main", { role: "user", content: "consulta fora do espaço" });
    expect((await handlers.searchSessions({ query: "consulta" })).total).toBe(0);
    await expect(handlers.spaceSelect({ id: old, newWindow: true })).rejects.toThrow();
    await handlers.spaceSelect({ id: "default" });
    expect(host.snapshot().projectSpaces?.selectedId).toBe("default");
  } finally {
    await done();
  }
});

test("a space opens in a new window at its remembered session", async () => {
  const { host, repo, manifest, done, openedWindows, options } = await setup();
  try {
    const { handlers } = host;
    const personal = await handlers.spaceSave(personalSpace);
    await handlers.workspaceOpen({ path: manifest });
    await handlers.projectMoveToSpace({ path: manifest, spaceId: personal });
    const remembered = host.core.conversation.id;
    host.core.store.addMessage(remembered, "main", { role: "user", content: "remembered" });
    await handlers.sessionNew(undefined);
    host.core.store.addMessage(host.core.conversation.id, "main", { role: "user", content: "newest" });
    await handlers.sessionOpen({ id: remembered });
    await handlers.workspaceOpen({ path: repo });
    expect(spaceOf(host, personal).canOpen).toBe(true);
    await handlers.spaceSelect({ id: "all" });
    await handlers.spaceSelect({ id: personal, newWindow: true });
    expect(openedWindows).toEqual([[manifest, remembered]]);
    const second = new Host({ ...options, ...newWindowIntent(...openedWindows[0]!) });
    try {
      await second.start();
      expect(second.snapshot().projectSpaces?.selectedId).toBe(personal);
      expect(host.snapshot().projectSpaces?.selectedId).toBe("all");
    } finally {
      await second.shutdown();
    }
  } finally {
    await done();
  }
});

test("saving the default space under its translated label keeps the name translatable", async () => {
  const { host, done } = await setup();
  try {
    await host.handlers.spaceSave({ id: "default", name: "Geral", icon: "Star", color: "red" });
    expect(spaceOf(host, "default")).toMatchObject({ name: "", color: "red" });
  } finally {
    await done();
  }
});

test("adding a folder moves a session off its unavailable folder", async () => {
  const { host, repo, manifest, done, pickFolder } = await setup();
  try {
    await host.handlers.workspaceOpen({ path: manifest });
    const { conversation } = host.core;
    const missing = { id: "gone", name: "gone", path: join(dirname(repo), "gone"), available: false };
    conversation.workspace = { ...conversation.workspace, folders: [missing], activeRootId: missing.id };
    const added = join(dirname(repo), "added");
    await mkdir(added);
    pickFolder(added);
    await host.handlers.projectFolderAdd(undefined);
    expect(host.core.conversation.workspace.activeRootId).toBe(identity(added));
  } finally {
    await done();
  }
});

test("deleting a session removes its checkpoints, delegate worktrees and preferences, and no other", async () => {
  const { host, repo, done } = await setup();
  try {
    const { handlers } = host;
    const deleted = host.core.conversation.id;
    host.core.store.addMessage(deleted, "main", { role: "user", content: "to delete" });
    await handlers.sessionNew(undefined);
    const kept = host.core.conversation.id;
    const { store } = host.core;
    store.addMessage(kept, "main", { role: "user", content: "to keep" });
    const refs = async () => (await git(repo, ["for-each-ref", "--format=%(refname)", "refs/codebun"])).toString().split("\n").filter(Boolean);
    await createCheckpoint(repo, deleted);
    await createCheckpoint(repo, kept);
    const worktree = join(dirname(repo), "worktrees", "change-1");
    await git(repo, ["worktree", "add", "--detach", worktree]);
    await git(repo, ["update-ref", "refs/codebun/changes/change-1/result", "HEAD"]);
    store.saveTask({
      id: "task-1", conversationId: deleted, state: "completed",
      changeSet: { id: "change-1", repository: repo, worktree },
    } as Task);
    const keys = [`goal-context:${deleted}:main`, `checkpoint-message:${deleted}:1`, `draft:${deleted}`];
    for (const key of keys) store.setPreference(key, "value");
    store.setPreference(`goal-context:${kept}:main`, "value");

    await handlers.sessionDelete({ id: deleted });

    expect(await refs()).toEqual([`refs/codebun/checkpoints/${kept}/1`]);
    expect(await Bun.file(join(worktree, "main.txt")).exists()).toBe(false);
    for (const key of keys) expect(host.core.store.preference(key)).toBeUndefined();
    expect(host.core.store.preference(`goal-context:${kept}:main`)).toBe("value");
  } finally {
    await done();
  }
});

test("shells of the same folder are numbered from the second on", () => {
  const terminals = createTerminals(() => {}, () => {});
  const open = () => terminals.open({ command: ["true"], cwd: tmpdir(), title: "app · bash", kind: "shell" }).terminal;
  try {
    const first = open();
    expect([first.title, open().title, open().title]).toEqual(["app · bash", "app · bash 2", "app · bash 3"]);
    terminals.close(first.id);
    expect(open().title).toBe("app · bash");
  } finally {
    terminals.closeAll();
  }
});

test("GitHub account choices follow the project space, allow root overrides and clear on deletion", async () => {
  const { host, repo, done } = await setup();
  try {
    const { handlers } = host;
    const { workspace } = host.core.conversation;
    const scope = { workspaceId: workspace.id, rootId: workspace.activeRootId };
    const spaceId = await handlers.spaceSave(personalSpace);
    const choice = { mode: "account" as const, login: "private-user", https: true, sessions: false };
    const login = () => host.snapshot().projectSpaces?.githubLogins?.[scope.rootId];
    await handlers.githubSave({ changes: [{ scope: { spaceId }, choice }] });
    expect(login()).toBeUndefined();
    await handlers.projectMoveToSpace({ path: repo, spaceId });
    expect(login()).toBe(choice.login);
    await handlers.githubSave({ changes: [{ scope, choice: { mode: "system" } }] });
    expect(login()).toBeUndefined();
    await handlers.githubSave({ changes: [{ scope, choice: { ...choice, login: "other-user" } }] });
    expect(login()).toBe("other-user");
    expect(() => handlers.githubSave({ changes: [{ scope: { ...scope, workspaceId: "other" }, choice: null }] })).toThrow();
    expect(() => handlers.githubSave({ changes: [{ scope, choice: { ...choice, login: "invalid login" } }] })).toThrow();
    expect(login()).toBe("other-user");
    expect(() => handlers.githubSave({ changes: [
      { scope, choice: null }, { scope: { spaceId }, choice: { ...choice, login: "invalid login" } },
    ] })).toThrow();
    expect(login()).toBe("other-user");
    await handlers.githubSave({ changes: [{ scope, choice: null }] });
    expect(login()).toBe(choice.login);
    await handlers.spaceDelete({ id: spaceId });
    expect(login()).toBeUndefined();
    expect(host.core.store.preference(`github:space:${spaceId}`)).toBeUndefined();
  } finally {
    await done();
  }
});

test("Git panel uses the selected login for PRs and commits with the configured Git author", async () => {
  const { host, repo, done } = await setup();
  const originalPath = process.env.PATH;
  try {
    const directory = dirname(repo);
    await writeFile(join(directory, "gh"), `#!/bin/sh
case "$1 $2" in
  "auth status") echo '{"hosts":{"github.com":[{"login":"work","state":"success","token":"hidden"}]}}' ;;
  "auth token") test -z "$GH_TOKEN$GITHUB_TOKEN" && echo "fixture-$6" ;;
  "api --hostname") echo '{"login":"work","id":7,"name":"Work Person","email":null}' ;;
  "pr list") test "$GH_TOKEN" = fixture-work && echo '[{"number":7}]' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    process.env.PATH = directory + ":" + originalPath;
    const { handlers } = host;
    const scope = { spaceId: "default" };
    const author = { name: "Work", email: "work@example.org" };
    const choice = { mode: "account" as const, login: "work", https: true, sessions: false, author };
    expect(await handlers.githubSettings({ scopes: [scope] })).toEqual({ accounts: ["work"], choices: [null] });
    host.core.store.setPreference("github:space:default", "broken");
    expect((await handlers.githubSettings({ scopes: [scope] })).choices).toEqual([null]);
    await handlers.githubSave({ changes: [{ scope, choice }] });
    expect(await handlers.plugin({ id: "git", name: "prs" })).toEqual([{ number: 7 }]);
    await writeFile(join(repo, "main.txt"), "changed");
    await git(repo, ["add", "main.txt"]);
    await handlers.plugin({ id: "git", name: "commit", input: { message: "test", amend: false } });
    expect((await git(repo, ["log", "-1", "--format=%an <%ae> %ce"])).toString().trim())
      .toBe("Work <work@example.org> work@example.org");
    await handlers.githubSave({ changes: [{ scope, choice: { ...choice, login: "mismatch" } }] });
    await expect(handlers.plugin({ id: "git", name: "prs" })).rejects.toThrow(t("github.loginRequired", { login: "mismatch" }));
  } finally {
    process.env.PATH = originalPath;
    await done();
  }
});
