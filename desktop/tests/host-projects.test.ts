import { expect, test } from "bun:test";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { identity } from "../../src/adapters/workspace/load";
import { setCoreLocale } from "../../src/i18n/core";
import { Store } from "../../src/adapters/storage/store";
import { fakeAdapters, fixture } from "../../tests/helpers";
import { Host } from "../src/host/host";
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
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    emit: () => {},
    pickFolder: async () => pickedFolder,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
    newWindow: () => {},
    zoom: () => {},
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
  });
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
  return { host, repo: harness.repo, manifest, done, pickFolder };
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

    host.handlers.projectArchive({ path: repo, archived: true });
    expect(
      projects(host).map(({ name, archived }) => [name, archived]),
    ).toEqual([
      ["other", false],
      ["repo", true],
    ]);
    host.handlers.projectArchive({ path: repo, archived: false });
    expect(projects(host)[0]).toMatchObject({ name: "repo", archived: false });

    host.handlers.projectArchive({ path: repo, archived: true });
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

test("another project's sessions are listed and removed with its folders", async () => {
  const { host, repo, manifest, done } = await setup();
  try {
    await host.handlers.workspaceOpen({ path: manifest });
    const otherSession = host.core.conversation.id;
    const otherWorkspace = host.core.conversation.workspace.id;
    host.core.store.createFolder(otherWorkspace, "Pasta");
    expect(() => host.handlers.projectRemove({ path: manifest })).toThrow(
      "Abra outro projeto antes de remover este.",
    );
    await host.handlers.workspaceOpen({ path: repo });

    expect(
      await host.handlers.projectSessions({ path: manifest }),
    ).toMatchObject([
      { id: otherSession, current: false, heldElsewhere: false },
    ]);

    host.core.store.setPreference(`lease:${otherSession}`, String(process.ppid));
    expect(() => host.handlers.projectRemove({ path: manifest })).toThrow(
      "Esta sessão está trabalhando",
    );
    host.core.store.setPreference(`lease:${otherSession}`, "");

    host.handlers.projectRemove({ path: manifest });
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

    host.handlers.projectArchive({ path: movedPath, archived: true });
    host.handlers.projectArchive({ path: movedPath, archived: false });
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
