import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Host } from "../src/host/host";
import lsp from "../src/features/lsp/manifest";
import excalidraw from "../src/features/excalidraw/manifest";
import type { CodeLens, InlayHint } from "../src/features/lsp/shared";
import type { CommandInput, Events } from "../src/contracts/protocol";

const command = [process.execPath, join(import.meta.dir, "lsp-server.ts")];
const semanticRange = { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } };

async function setup() {
  const harness = await fixture();
  const events: { name: keyof Events; payload: any }[] = [];
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    emit: (name, payload) => void events.push({ name, payload }),
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
    newWindow: () => {},
    zoom: () => {},
    statePath: join(harness.directory, "state/db"),
    native: fakeAdapters(),
    workspace: harness.repo,
    loginCommand: () => ({
      command: join(harness.directory, "no-login"),
      args: [],
    }),
    rtk: { executable: null, home: join(harness.directory, "home") },
    voice: {
      voiceSupported: () => false,
      voiceInstalled: () => false,
      voiceDownloadSize: () => 0,
      otherRecognition: () => false,
    },
    plugins: [
      { manifest: lsp, service: () => import("../src/features/lsp/host") },
      { manifest: excalidraw },
    ],
  });
  await host.start();
  await host.handlers.ready(undefined);
  host.handlers.setLocale({ locale: "pt" });
  const call = (name: string, input?: unknown) =>
    host.handlers.plugin({ id: "lsp", name, input });
  const pushed = (name: string) =>
    events
      .filter((event) => event.name === "plugin" && event.payload.name === name)
      .map((event) => event.payload.payload);
  const done = async () => {
    await host.shutdown();
    await harness.cleanup();
  };
  return { f: harness, host, call, pushed, done };
}

test("the host exposes window editor state through the session port", async () => {
  const { f: workspace, host, done } = await setup();
  try {
    const editor = host.core.editor!;
    const path = join(workspace.repo, "a.ts");
    const openPaths = Array.from({ length: 201 }, (_, index) => join(workspace.repo, `${index}.ts`));
    expect(editor.snapshot()).toBeUndefined();
    const state = {
      path, line: 12, column: "5",
      selection: { startLine: 10, endLine: 14, text: "x".repeat(4001) },
      openPaths: [false, ...openPaths], unsavedPaths: [path, null, "relative.ts"],
    } as unknown as CommandInput<"editorState">;
    expect(host.handlers.editorState(state)).toBeNull();
    expect(editor.snapshot()).toEqual({
      path, line: 12,
      selection: { startLine: 10, endLine: 14, text: "x".repeat(4000) },
      openPaths: openPaths.slice(0, 200), unsavedPaths: [path],
    });
    expect(host.handlers.editorState({ ...state, path: null, openPaths: [] })).toBeNull();
    expect(editor.snapshot()).toEqual({ openPaths: [], unsavedPaths: [path] });
  } finally {
    await done();
  }
});

test("the session editor port converts and caps diagnostics from disk files", async () => {
  const { f: workspace, host, call, done } = await setup();
  try {
    const path = join(workspace.repo, "a.ts");
    await writeFile(path, "\n" + "// TODO\n".repeat(201));
    await call("configure", { id: "typescript", enabled: true, command });
    const diagnosis = await host.core.editor!.diagnostics([path, join(workspace.repo, "main.txt")]);
    expect(diagnosis).toMatchObject({
      checkedPaths: [path], unsupportedPaths: [join(workspace.repo, "main.txt")], truncated: true,
    });
    expect(diagnosis.diagnostics).toHaveLength(200);
    expect(diagnosis.diagnostics[0]).toMatchObject({
      path, line: 2, column: 1, severity: "warning", message: "TODO found", source: "fake",
    });
    expect((await host.core.editor!.diagnostics(undefined)).diagnostics).toEqual([]);
  } finally {
    await done();
  }
});

test("the editor port respects feature switches and the session shown in the window", async () => {
  const { host, done } = await setup();
  try {
    const editor = host.core.editor!;
    expect(editor.canDrawOnWhiteboard()).toBe(true);
    host.handlers.featureEnable({ id: "excalidraw", enabled: false });
    expect(editor.canDrawOnWhiteboard()).toBe(false);
    host.handlers.featureEnable({ id: "excalidraw", enabled: true });
    await host.handlers.saveDraft({ text: "started", attachments: [] });
    await host.handlers.sessionNew(undefined);
    expect(editor.canDrawOnWhiteboard()).toBe(false);
    expect(host.core.editor!.canDrawOnWhiteboard()).toBe(true);
    host.handlers.featureEnable({ id: "lsp", enabled: false });
    await expect(host.core.editor!.diagnostics(undefined)).rejects.toThrow("LSP está desligado.");
    host.handlers.setLocale({ locale: "en" });
    await expect(host.core.editor!.diagnostics(undefined)).rejects.toThrow("LSP is off.");
  } finally {
    await done();
  }
});

test("the builtin servers are listed; a server that is on serves its files through the whole protocol", async () => {
  const { f: testHost, host, call, pushed, done } = await setup();
  try {
    const listed = (await call("servers")) as any[];
    expect(
      listed.map((server) => [
        server.id,
        server.enabled,
        server.builtin,
        server.running,
      ]),
    ).toEqual([
      ["typescript", true, true, false],
      ["rust", true, true, false],
      ["python", false, true, false],
      ["go", false, true, false],
    ]);
    await call("configure", { id: "typescript", enabled: false });
    const path = join(testHost.repo, "a.ts");
    const workspaceId = host.core.conversation.workspace.id;
    expect(
      await call("open", { path, text: "let x = 1; // TODO\nfoo\n" }),
    ).toBeUndefined();
    expect(pushed("server")).toEqual([]);

    const configured = (await call("configure", {
      id: "typescript",
      enabled: true,
      command,
    })) as any[];
    expect(configured[0]).toMatchObject({
      id: "typescript",
      enabled: true,
      found: process.execPath,
      running: false,
    });
    expect(host.core.store.preference("feature:lsp:servers")).toContain(
      process.execPath,
    );

    expect(
      await call("open", { path, text: "let x = 1; // TODO\nfoo\n" }),
    ).toEqual({ server: "typescript" });
    expect(await call("semanticTokens", { path, range: semanticRange })).toBeUndefined();
    expect(pushed("server")).toEqual([{ id: "typescript", running: true }]);
    await until(() => pushed("diagnostics").length > 0);
    expect(pushed("diagnostics")[0]).toEqual({
      workspaceId,
      path,
      diagnostics: [
        {
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 18 },
          },
          severity: 2,
          message: "TODO found",
          source: "fake",
        },
      ],
    });
    expect(await call("problems")).toEqual({
      [path]: pushed("diagnostics")[0].diagnostics,
    });
    expect(await call("hover", { path, line: 0, character: 4 })).toEqual({
      contents: "hovered 0:4",
      range: {
        start: { line: 0, character: 4 },
        end: { line: 0, character: 5 },
      },
    });
    expect(await call("definition", { path, line: 0, character: 4 })).toEqual([
      {
        path,
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 3 },
        },
      },
    ]);
    expect(
      (
        (await call("references", { path, line: 0, character: 4 })) as any[]
      ).map((match) => match.path),
    ).toEqual([path, join(testHost.repo, "other.ts")]);
    expect(
      await call("rename", { path, line: 0, character: 1, newName: "y" }),
    ).toEqual({
      [path]: [
        {
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 3 },
          },
          newText: "y",
        },
      ],
    });
    expect(
      await call("format", { path, tabSize: 2, insertSpaces: true }),
    ).toEqual([
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: 1, character: 0 },
        },
        newText: "formatted\n",
      },
    ]);
    expect(await call("completion", { path, line: 0, character: 4 })).toEqual([
      {
        label: "hello",
        kind: 3,
        detail: "fn",
        insertText: undefined,
        textEdit: undefined,
        documentation: "says hi",
      },
    ]);
    await call("change", { path, text: "let x = 1;\n" });
    await until(() => pushed("diagnostics").length === 2);
    expect(pushed("diagnostics")[1]).toEqual({ workspaceId, path, diagnostics: [] });
    expect(await call("problems")).toEqual({});
    await call("close", { path });
    await expect(
      call("hover", { path, line: 0, character: 0 }),
    ).rejects.toThrow("não está aberto");
    host.handlers.featureEnable({ id: "lsp", enabled: false });
    await until(() => pushed("server").length === 2);
    expect(pushed("server")[1]).toEqual({
      id: "typescript",
      running: false,
      error: undefined,
    });
  } finally {
    await done();
  }
});

test.each([
  ["range", [1, 2, 1, 0, 1]],
  ["full", [0, 1, 1, 1, 0]],
])("semantic tokens use the advertised %s method and return the server legend", async (mode, tokens) => {
  const { f: testHost, call, done } = await setup();
  try {
    const path = join(testHost.repo, "semantic.ts");
    await call("configure", { id: "typescript", enabled: true, command: [...command, mode] });
    expect(await call("open", { path, text: "fn()\n  x" })).toEqual({ server: "typescript", semanticTokens: true });
    expect(await call("semanticTokens", { path, range: semanticRange })).toEqual({
      legend: { tokenTypes: ["variable", "function"], tokenModifiers: ["readonly"] },
      data: tokens,
    });
  } finally {
    await done();
  }
});

test("a server that is not installed is refused when a file of its kind opens; the person's own servers come and go", async () => {
  const { f: testHost, call, done } = await setup();
  try {
    const list = (await call("configure", {
      id: "zz1",
      name: "Zed",
      extensions: [".zz", "ZZ"],
      command: ["nope-not-installed"],
      enabled: true,
    })) as any[];
    expect(list.map((server) => server.id)).toEqual(["typescript", "rust", "python", "go", "zz1"]);
    expect(list[4]).toMatchObject({
      name: "Zed",
      extensions: ["zz"],
      enabled: true,
    });
    expect(list[4].found).toBeUndefined();
    expect(list[4].builtin).toBeFalsy();
    await expect(
      call("open", { path: join(testHost.repo, "a.zz"), text: "" }),
    ).rejects.toThrow("não está instalado");
    expect(
      ((await call("configure", { id: "zz1", remove: true })) as any[]).map(
        (server) => server.id,
      ),
    ).toEqual(["typescript", "rust", "python", "go"]);
    expect(
      (
        (await call("configure", { id: "typescript", remove: true })) as any[]
      ).map((server) => server.id),
    ).toEqual(["typescript", "rust", "python", "go"]);
  } finally {
    await done();
  }
});

test("code lenses resolve and commands keep concurrent workspace edits separate", async () => {
  const { f: testHost, call, done } = await setup();
  try {
    const path = join(testHost.repo, "lens.ts");
    await call("configure", { id: "typescript", enabled: true, command });
    await call("open", { path, text: "initial" });
    const [initial] = (await call("codeLens", { path })) as CodeLens[];
    expect(initial.data).toMatchObject({ text: "initial" });

    await call("change", { path, text: "updated" });
    const [unresolved, direct] = (await call("codeLens", { path })) as CodeLens[];
    expect(await call("codeLensResolve", { path, lens: direct })).toEqual(direct);
    const lens = (await call("codeLensResolve", { path, lens: unresolved })) as CodeLens;
    expect(lens.command).toMatchObject({ title: "Run updated", command: "test.run" });

    const [lensEdits, actionEdits] = await Promise.all([
      call("codeLensExecute", { path, command: lens.command }),
      call("codeActionApply", {
        path,
        action: { title: "Run action", command: { ...lens.command, arguments: [`file://${path}`, "from action"] } },
      }),
    ]);
    expect(lensEdits).toEqual({ [path]: [{ range: lens.range, newText: "updated" }] });
    expect(actionEdits).toEqual({ [path]: [{ range: lens.range, newText: "from action" }] });
    await call("change", { path, text: "" });
    expect(await call("codeLens", { path })).toEqual([]);
  } finally {
    await done();
  }
});

test("inlay hints preserve the requested positions and resolve their text edits", async () => {
  const { f: testHost, call, done } = await setup();
  try {
    const path = join(testHost.repo, "hint.ts");
    await call("configure", { id: "typescript", enabled: true, command });
    await call("open", { path, text: "let sample" });
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } };
    const [hint] = (await call("inlayHint", { path, range })) as InlayHint[];
    expect(hint).toEqual({ position: range.end, label: [{ value: ": " }, { value: "number" }], data: { revision: "let sample" } });
    expect(await call("inlayHintResolve", { path, hint })).toEqual({
      ...hint,
      textEdits: [{ range: { start: range.end, end: range.end }, newText: ": number" }],
    });
    await call("change", { path, text: "" });
    expect(await call("inlayHint", { path, range })).toEqual([]);
  } finally {
    await done();
  }
});
