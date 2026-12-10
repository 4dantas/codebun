import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { runLocalCommand as command } from "../src/composition/local-commands";
import type { Modal } from "../src/presentation/commands/commands";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture } from "./helpers";

async function openWorkspaceMenuFixture() {
  const sandbox = await fixture();
  const web = join(sandbox.directory, "web app");
  const missing = join(sandbox.directory, "missing app");
  await mkdir(web);
  const source = join(sandbox.directory, "team.code-workspace");
  const contents = `{ // preserve workspace comments\n  "folders": [{"name":"API atual","path":"./repo"},{"name":"Web app","path":"./web app"},{"name":"Missing app","path":"./missing app"}],\n  "settings":{"editor.fontSize":15}, "custom":{"preserved":true}\n}\n`;
  await writeFile(source, contents);
  const neighbor = join(sandbox.directory, "neighbor.code-workspace");
  await writeFile(
    neighbor,
    JSON.stringify({ folders: [{ path: "./web app" }] }),
  );
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(source),
    adapters,
  );
  await core.modelOptions();
  const updates: Modal[] = [];
  const opened: string[] = [];
  const interfaceActions = {
    modal: (modal: Modal) => {
      updates.push(modal);
    },
    selectTask: () => {},
    open: async (path: string) => {
      opened.push(path);
    },
    quit: async () => {},
    login: async () => {},
    files: () => {},
  };
  const currentModal = () => updates.at(-1)!;
  const open = async (line = "/workspace") => {
    await command(core, line, interfaceActions);
    return currentModal();
  };
  const cleanup = async () => {
    await core.shutdown();
    await sandbox.cleanup();
  };
  return {
    ...sandbox,
    source,
    contents,
    neighbor,
    web,
    missing,
    adapters,
    core,
    updates,
    opened,
    menu: currentModal,
    open,
    cleanup,
  };
}

test("workspace menu separates current folders from other workspaces and exposes paths, availability and active root", async () => {
  const harness = await openWorkspaceMenuFixture();
  try {
    const originalConversation = structuredClone(harness.core.conversation);
    const session = harness.core.main.session;
    const currentModal = await harness.open();
    expect(currentModal.text).toContain("Workspace: team");
    expect(currentModal.text).toContain(harness.source);
    expect(currentModal.text).toContain("3 pastas · 2 disponíveis · 1 indisponível");
    expect(currentModal.selectedValue).toBe(
      `root:${harness.core.conversation.workspace.activeRootId}`,
    );
    const roots = currentModal.choices!.filter((choice) =>
      choice.value.startsWith("root:"),
    );
    expect(roots).toHaveLength(3);
    expect(roots[0]!.name).toBe("API atual · ativa · disponível");
    expect(roots[1]!.name).toBe("Web app · disponível");
    expect(roots[2]!.name).toBe("Missing app · indisponível");
    expect(roots.map((choice) => choice.description)).toEqual([
      harness.repo,
      harness.web,
      harness.missing,
    ]);
    expect(currentModal.choices!.some((choice) => choice.value === harness.neighbor)).toBe(
      false,
    );
    expect(currentModal.choices!.at(-1)!.name).toBe("Abrir outro workspace…");
    await currentModal.choose!(currentModal.selectedValue!);
    expect(harness.core.main.session).toBe(session);
    expect(harness.core.conversation).toEqual(originalConversation);
    await expect(currentModal.choose!(roots[2]!.value)).rejects.toThrow(harness.missing);
    expect(harness.core.main.session).toBe(session);
    expect(harness.core.conversation.workspace.activeRootId).toBe(
      originalConversation.workspace.activeRootId,
    );
    expect(harness.opened).toEqual([]);
    expect(await readFile(harness.source, "utf8")).toBe(harness.contents);
  } finally {
    await harness.cleanup();
  }
});

test("workspace folder availability is refreshed and a disappeared folder never reroutes execution", async () => {
  const harness = await openWorkspaceMenuFixture();
  try {
    const first = await harness.open();
    const web = first.choices!.find((choice) => choice.description === harness.web)!;
    const session = harness.core.main.session;
    const originalRoot = harness.core.conversation.workspace.activeRootId;
    await rm(harness.web, { recursive: true });
    await expect(first.choose!(web.value)).rejects.toThrow(
      "Pasta indisponível",
    );
    expect(harness.core.main.session).toBe(session);
    expect(harness.core.conversation.workspace.activeRootId).toBe(originalRoot);
    const refreshedFolderMenu = await harness.open();
    expect(
      refreshedFolderMenu.choices!.find((choice) => choice.description === harness.web)!.name,
    ).toContain("indisponível");
    await mkdir(harness.missing);
    const restoredFolderMenu = await harness.open();
    const availableFolderChoice = restoredFolderMenu.choices!.find(
      (choice) => choice.description === harness.missing,
    )!;
    expect(availableFolderChoice.name).toBe("Missing app · disponível");
    harness.core.conversation.model = "fixture";
    harness.core.conversation.effort = "xhigh";
    harness.core.conversation.ultracode = true;
    harness.core.conversation.mode = "plan";
    await restoredFolderMenu.choose!(availableFolderChoice.value);
    expect(harness.core.conversation.workspace.activeRootId).toBe(
      availableFolderChoice.value.slice(5),
    );
    const sessionOptions = harness.adapters.codex.sessions.at(-1)!.options;
    expect(sessionOptions.cwd).toBe(harness.missing);
    expect(sessionOptions.model).toBe("fixture");
    expect(sessionOptions.effort).toBe("xhigh");
    expect(sessionOptions.ultracode).toBe(true);
    expect(sessionOptions.mode).toBe("plan");
    expect(await readFile(harness.source, "utf8")).toBe(harness.contents);
  } finally {
    await harness.cleanup();
  }
});

test("other-workspace discovery stays separate, supports back navigation and keeps asynchronous modal identity", async () => {
  const harness = await openWorkspaceMenuFixture();
  try {
    const first = await harness.open();
    expect(first.replaceId).toBe(harness.updates[0]!.id);
    const count = harness.updates.length;
    await first.choose!("workspace:other");
    const loading = harness.updates[count]!;
    const other = harness.menu();
    expect(other.id).not.toBe(first.id);
    expect(other.replaceId).toBe(loading.id);
    expect(
      other.choices!.some((choice) => choice.value.startsWith("root:")),
    ).toBe(false);
    expect(other.choices!.some((choice) => choice.value === harness.source)).toBe(
      false,
    );
    expect(
      other.choices!.find((choice) => choice.value === harness.neighbor)?.description,
    ).toBe(harness.neighbor);
    await other.choose!("workspace:back");
    expect(harness.menu().selectedValue).toBe(first.selectedValue);
    expect(
      harness.menu().choices!.filter((choice) => choice.value.startsWith("root:")),
    ).toHaveLength(3);
    await harness.menu().choose!("workspace:other");
    await harness.menu().choose!(harness.neighbor);
    expect(harness.opened).toEqual([harness.neighbor]);
    const sessions = await harness.open("/sessions");
    expect(sessions.title).toBe("Sessões do workspace");
    expect(sessions.selectedValue).toBe(harness.core.conversation.id);
  } finally {
    await harness.cleanup();
  }
});
