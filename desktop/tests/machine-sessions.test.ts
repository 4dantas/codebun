import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { identity, within } from "../../src/adapters/workspace/load";
import { finishGoal, startGoal } from "../../src/domain/goal";
import { findSessionOwnership } from "../src/host/sessions/session-ownership";
import { setCoreLocale } from "../../src/i18n/core";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Host } from "../src/host/host";
import { createTerminals } from "../src/host/workspace/terminals";

const machineSource = "codebun:machine";

async function setup() {
  const harness = await fixture();
  const statePath = join(harness.directory, "state/db");
  const native = fakeAdapters();
  let host: Host;
  const terminalScopes: (string | undefined)[] = [];
  const start = async (workspace?: string) => {
    host = new Host({
      version: "test",
      invocation: { command: "true", args: [] },
      emit: () => {},
      pickFolder: async () => undefined,
      pickFiles: async () => [],
      window: () => {},
      openExternal: () => {},
      newWindow: () => {},
      notifications: { publish: () => {} },
      terminals: (onData, onChange) => {
        const terminals = createTerminals(onData, onChange);
        const list = terminals.list.bind(terminals);
        terminals.list = (scope) => {
          terminalScopes.push(scope);
          return list(scope);
        };
        terminals.open = () => {
          throw new Error("Refusing to run a terminal from a test");
        };
        return terminals;
      },
      statePath,
      native,
      workspace,
      loginCommand: () => ({ command: "true", args: [] }),
      rtk: { executable: null, home: join(harness.directory, "home") },
    });
    await host.start();
    await host.handlers.ready(undefined);
    return host;
  };
  const restart = async () => {
    await host.shutdown();
    return start();
  };
  const done = async () => {
    setCoreLocale("pt");
    await host.shutdown();
    await harness.cleanup();
  };
  return { repo: harness.repo, native, start, restart, done, terminalScopes };
}

type Native = ReturnType<typeof fakeAdapters>;

async function connectClaude(host: Host) {
  await host.handlers.pluginConnect({ id: "claude" });
  await until(() => host.core.main.engine === "claude" && !host.core.switching);
}

async function send(host: Host, native: Native, text: string) {
  await until(() => host.core.main.engine === "claude" && !host.core.switching);
  await host.handlers.submit({ text });
  const sentTo = () =>
    native.claude.sessions.findLast((session) => session.prompts.some((prompt) => prompt.includes(text)));
  await until(() => !!sentTo() && !host.core.main.busy);
  return sentTo()!.options.cwd;
}

const directoryOf = (host: Host) => host.core.conversation.workspace.folders[0]!.path;

const texts = (host: Host) => host.core.messages().map((message) => message.text);

const sessionIds = async (host: Host, path: string) =>
  (await host.handlers.projectSessions({ path })).map((session) => session.id).sort();

async function expectOutsideProjects(host: Host, projectPaths: string[]) {
  expect(host.snapshot().projects.map((project) => project.path)).toEqual(projectPaths);
  expect(await host.handlers.workspaces(undefined)).toEqual(projectPaths);
}

test("a host with no project and no last workspace starts on the machine", async () => {
  const { native, start, done } = await setup();
  try {
    const host = await start();
    expect(host.snapshot().welcome).toBe(false);
    expect(host.core.conversation.workspace).toMatchObject({ id: "machine", source: machineSource });
    expect(existsSync(directoryOf(host))).toBe(true);

    await connectClaude(host);
    expect(await send(host, native, "olá máquina")).toBe(directoryOf(host));
    expect(await sessionIds(host, machineSource)).toEqual([host.core.conversation.id]);
    await expectOutsideProjects(host, []);
  } finally {
    await done();
  }
});

test("all projects survives a restart until a specific space is selected", async () => {
  const { repo, start, restart, done } = await setup();
  try {
    const host = await start(repo);
    const personal = await host.handlers.spaceSave({ name: "Personal", icon: "Star", color: "green" });
    await host.handlers.projectMoveToSpace({ path: repo, spaceId: personal });
    const otherProject = join(repo, "other");
    await mkdir(otherProject);
    await host.handlers.spaceSelect({ id: "all" });
    await host.handlers.workspaceOpen({ path: otherProject });

    const reopened = await restart();
    expect(reopened.snapshot().projectSpaces?.selectedId).toBe("all");
    expect(reopened.snapshot().projects.map((project) => project.path).sort()).toEqual([repo, otherProject]);
    await reopened.handlers.spaceSelect({ id: personal });

    const scoped = await restart();
    expect(scoped.snapshot().projectSpaces?.selectedId).toBe(personal);
    expect(scoped.snapshot().projects.map((project) => project.path)).toEqual([repo]);
    await scoped.handlers.spaceSelect({ id: "all" });
    await scoped.handlers.spaceSelect({ id: personal });
    expect((await restart()).snapshot().projectSpaces?.selectedId).toBe(personal);
  } finally {
    await done();
  }
});

test("all projects survives a restart with an independent session active", async () => {
  const { repo, start, restart, done } = await setup();
  try {
    const host = await start(repo);
    await host.handlers.spaceSelect({ id: "all" });
    await host.handlers.sessionNew({ path: machineSource });
    const reopened = await restart();
    expect(reopened.core.conversation.workspace.source).toBe(machineSource);
    expect(reopened.snapshot().projectSpaces?.selectedId).toBe("all");
  } finally {
    await done();
  }
});

test("machine conversations opened from a project keep their own directory and history", async () => {
  const { repo, native, start, done } = await setup();
  try {
    const host = await start(repo);
    const projectSession = host.core.conversation.id;
    await connectClaude(host);
    await send(host, native, "no projeto");

    await host.handlers.sessionNew({ path: machineSource });
    expect(host.core.conversation.workspace).toMatchObject({ id: "machine", source: machineSource });
    expect(host.snapshot().welcome).toBe(false);
    const first = { id: host.core.conversation.id, directory: directoryOf(host) };
    expect(await send(host, native, "primeira independente")).toBe(first.directory);

    await host.handlers.sessionNew({ path: machineSource });
    const second = { id: host.core.conversation.id, directory: directoryOf(host) };
    expect(second.id).not.toBe(first.id);
    expect(second.directory).not.toBe(first.directory);
    expect(within(first.directory, repo)).toBe(false);
    expect(within(second.directory, repo)).toBe(false);
    expect(await send(host, native, "segunda independente")).toBe(second.directory);
    expect(existsSync(first.directory)).toBe(true);
    expect(existsSync(second.directory)).toBe(true);

    expect(await sessionIds(host, machineSource)).toEqual([first.id, second.id].sort());
    expect(await sessionIds(host, repo)).toEqual([projectSession]);

    await host.handlers.sessionOpen({ id: first.id });
    expect(host.core.conversation).toMatchObject({ id: first.id, workspace: { id: "machine" } });
    expect(directoryOf(host)).toBe(first.directory);
    expect(texts(host)).toContain("primeira independente");
    expect(texts(host)).not.toContain("segunda independente");
    expect(await send(host, native, "de volta à primeira")).toBe(first.directory);

    await host.handlers.sessionOpen({ id: projectSession });
    expect(host.core.conversation.workspace.id).toBe(identity(repo));
    expect(texts(host)).toContain("no projeto");
    const found = await host.handlers.searchSessions({ query: "primeira independente" });
    expect(found.results.map((session) => session.id)).toContain(first.id);
    const suggestions = await host.handlers.promptContext(undefined);
    expect(suggestions.history.some((message) => message.text.includes("independente"))).toBe(false);
    await expectOutsideProjects(host, [repo]);
  } finally {
    await done();
  }
});

test("removing the only project leaves its files and opens independent sessions across restarts", async () => {
  const { repo, start, restart, done } = await setup();
  try {
    const host = await start(repo);
    const sessionId = host.core.conversation.id;
    await host.handlers.projectRemove({ path: repo });
    expect(host.core.conversation.workspace.source).toBe(machineSource);
    expect(host.core.store.conversation(sessionId)).toBeUndefined();
    expect(existsSync(repo)).toBe(true);
    await expectOutsideProjects(host, []);
    const reopened = await restart();
    expect(reopened.core.conversation.workspace.source).toBe(machineSource);
    await expectOutsideProjects(reopened, []);
  } finally {
    await done();
  }
});

test("archiving the open project preserves its session and returns to the previous independent session", async () => {
  const { repo, start, done } = await setup();
  try {
    const host = await start();
    const independentId = host.core.conversation.id;
    await host.handlers.workspaceOpen({ path: repo });
    const projectSession = host.core.conversation.id;
    await host.handlers.projectArchive({ path: repo, archived: true });
    expect(host.core.conversation.id).toBe(independentId);
    expect(host.snapshot().projects).toMatchObject([{ path: repo, current: false, archived: true }]);
    await host.handlers.workspaceOpen({ path: repo });
    expect(host.core.conversation.id).toBe(projectSession);
    expect(host.snapshot().projects).toMatchObject([{ path: repo, current: true, archived: false }]);
  } finally {
    await done();
  }
});

test("removing a project with a running session keeps the project and work intact", async () => {
  const { start, repo, native, done } = await setup();
  try {
    const host = await start(repo);
    await connectClaude(host);
    native.claude.hold = true;
    const original = host.core;
    await host.handlers.submit({ text: "continue trabalhando" });
    await until(() => native.claude.active === 1);
    await expect(Promise.resolve(host.handlers.projectRemove({ path: repo }))).rejects.toThrow(original.conversation.title);
    expect(host.core).toBe(original);
    expect(native.claude.active).toBe(1);
    await expectOutsideProjects(host, [repo]);
    await host.handlers.sessionNew({ path: machineSource });
    await expect(Promise.resolve(host.handlers.projectRemove({ path: repo }))).rejects.toThrow(original.conversation.title);
    expect(await sessionIds(host, repo)).toEqual([original.conversation.id]);
  } finally {
    await done();
  }
});

test("a project cannot be removed until a finished background session has released its store", async () => {
  const { start, repo, native, done } = await setup();
  try {
    const host = await start(repo);
    await connectClaude(host);
    native.claude.hold = true;
    const original = host.core;
    const { id } = original.conversation;
    await host.handlers.submit({ text: "teste em segundo plano" });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    await host.handlers.sessionNew({ path: machineSource });
    original.conversation.goal = finishGoal(startGoal("teste", new Date()), "complete", "ok");
    original.store.saveConversation(original.conversation);
    native.claude.sessions.at(-1)!.wait!.resolve({ text: "ok", status: "completed" });
    await until(() => !original.main.busy);
    await expect(Promise.resolve(host.handlers.projectRemove({ path: repo }))).rejects.toThrow();
    expect(host.core.store.conversation(id)).toBeDefined();
    await until(() => !findSessionOwnership(host.core.store)?.has(id));
    await host.handlers.projectRemove({ path: repo });
    expect(host.core.store.conversation(id)).toBeUndefined();
    await expectOutsideProjects(host, []);
  } finally {
    await done();
  }
});

test("a new turn during project removal keeps its session open", async () => {
  const { start, repo, native, done } = await setup();
  try {
    const host = await start(repo);
    await connectClaude(host);
    native.claude.hold = true;
    const original = host.core;
    const removal = Promise.resolve(host.handlers.projectRemove({ path: repo }));
    host.handlers.submit({ text: "nova tarefa" });
    await expect(removal).rejects.toThrow();
    expect(host.core).toBe(original);
    await until(() => native.claude.active === 1);
    await expectOutsideProjects(host, [repo]);
  } finally {
    await done();
  }
});

test("removal waits for another window to leave the project", async () => {
  const { start, repo, done } = await setup();
  const first = await start(repo);
  try {
    const second = await start(repo);
    const secondSession = second.core.conversation.id;
    await expect(Promise.resolve(first.handlers.projectRemove({ path: repo }))).rejects.toThrow();
    expect(first.core.conversation.workspace.id).toBe(identity(repo));
    expect(second.core.conversation.id).toBe(secondSession);
    await second.handlers.sessionNew({ path: machineSource });
    await first.handlers.projectRemove({ path: repo });
    expect(second.core.store.conversation(secondSession)).toBeUndefined();
    await expectOutsideProjects(first, []);
    await expectOutsideProjects(second, []);
  } finally {
    await first.shutdown();
    await done();
  }
});

test("machine conversations survive a restart", async () => {
  const { native, start, restart, done } = await setup();
  try {
    const host = await start();
    await connectClaude(host);
    const first = { id: host.core.conversation.id, directory: directoryOf(host) };
    await send(host, native, "antes de reiniciar");
    await host.handlers.sessionNew({ path: machineSource });
    const second = host.core.conversation.id;
    await send(host, native, "outra antes de reiniciar");

    const restarted = await restart();
    expect(restarted.snapshot().welcome).toBe(false);
    expect(restarted.core.conversation.workspace).toMatchObject({ id: "machine", source: machineSource });
    expect(await sessionIds(restarted, machineSource)).toEqual([first.id, second].sort());

    await restarted.handlers.sessionOpen({ id: first.id });
    expect(restarted.core.conversation.id).toBe(first.id);
    expect(directoryOf(restarted)).toBe(first.directory);
    expect(texts(restarted)).toContain("antes de reiniciar");
    expect(await send(restarted, native, "depois de reiniciar")).toBe(first.directory);
    await expectOutsideProjects(restarted, []);
  } finally {
    await done();
  }
});

test("moving a machine conversation to a project keeps its history", async () => {
  const { repo, native, start, done } = await setup();
  try {
    const host = await start(repo);
    await connectClaude(host);
    await host.handlers.sessionNew({ path: machineSource });
    const id = host.core.conversation.id;
    expect(await send(host, native, "nasceu fora do projeto")).not.toBe(repo);
    const history = texts(host);

    await host.handlers.sessionMoveToProject({ id, path: repo });
    expect(await sessionIds(host, machineSource)).not.toContain(id);
    expect(await sessionIds(host, repo)).toContain(id);

    await host.handlers.sessionOpen({ id });
    expect(host.core.conversation).toMatchObject({ id, workspace: { id: identity(repo) } });
    expect(texts(host)).toEqual(history);
    expect(await send(host, native, "agora no projeto")).toBe(repo);
    await expectOutsideProjects(host, [repo]);
  } finally {
    await done();
  }
});

test("a draft with only an attachment stays with its conversation and terminal scope", async () => {
  const { start, done, terminalScopes } = await setup();
  try {
    const host = await start();
    const original = host.core.conversation;
    const draft = { text: "", attachments: [{ id: "note", kind: "text" as const, name: "note", text: "saved" }] };
    await host.handlers.saveDraft(draft);
    await host.handlers.sessionNew({ path: machineSource });
    expect(host.core.conversation.id).not.toBe(original.id);
    expect(host.snapshot().draft.attachments).toEqual([]);
    expect(terminalScopes.at(-1)).toBe(host.core.conversation.workspace.activeRootId);
    expect(terminalScopes.at(-1)).not.toBe(original.workspace.activeRootId);
    await host.handlers.sessionOpen({ id: original.id });
    expect(host.snapshot().draft).toEqual(draft);
    expect(terminalScopes.at(-1)).toBe(original.workspace.activeRootId);
  } finally {
    await done();
  }
});

test("duplicating a conversation creates a new directory and restores it after restart", async () => {
  const { start, native, restart, done } = await setup();
  try {
    const host = await start();
    await connectClaude(host);
    const directory = await send(host, native, "original");
    const copy = await host.handlers.sessionDuplicate({ id: host.core.conversation.id });
    const copyDirectory = directoryOf(host);
    expect(copyDirectory).not.toBe(directory);
    expect(existsSync(copyDirectory)).toBe(true);
    const reopened = await restart();
    expect(reopened.core.conversation.id).toBe(copy.id);
    expect(directoryOf(reopened)).toBe(copyDirectory);
  } finally {
    await done();
  }
});

test("a running conversation stays live when switching to a project and back", async () => {
  const { start, repo, native, done } = await setup();
  try {
    const host = await start();
    await connectClaude(host);
    native.claude.hold = true;
    const original = host.core;
    const { id } = original.conversation;
    await host.handlers.submit({ text: "continue em segundo plano" });
    await until(() => native.claude.active === 1);
    await host.handlers.workspaceOpen({ path: repo });
    expect(host.snapshot().background).toContainEqual(expect.objectContaining({ id, workspaceId: "machine" }));
    await expect(Promise.resolve(host.handlers.sessionMoveToProject({ id, path: repo }))).rejects.toThrow();
    await host.handlers.sessionOpen({ id });
    expect(host.core).toBe(original);
    expect(native.claude.active).toBe(1);
  } finally {
    await done();
  }
});
