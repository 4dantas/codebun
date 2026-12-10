import { expect, test } from "bun:test";
import { join } from "node:path";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Host } from "../src/host/host";
import lsp from "../src/features/lsp/manifest";
import type { Events } from "../src/contracts/protocol";

const command = [process.execPath, join(import.meta.dir, "lsp-server.ts")];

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
