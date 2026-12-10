import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture, fakeAdapters } from "../../tests/helpers";
import { Host } from "../src/host/host";
import { fixturePdf } from "./documents.fixture";
import { Lightpanda } from "../../src/adapters/browser/lightpanda";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});
async function setup() {
  const harness = await fixture();
  cleanup.push(harness.cleanup);
  const second = join(harness.directory, "other");
  await mkdir(second);
  const workspace = join(harness.directory, "multi.code-workspace");
  await writeFile(
    workspace,
    JSON.stringify({ folders: [{ path: harness.repo }, { path: second }] }),
  );
  let destination: string | undefined;
  const notices: unknown[] = [];
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace,
    native: fakeAdapters(),
    statePath: join(harness.directory, "state/db"),
    plugins: [],
    rtk: { executable: null, home: join(harness.directory, "home") },
    browser: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => destination,
    window() {},
    openExternal() {},
    newWindow() {},
    zoom() {},
    emit(name, value) {
      if (name === "toast") notices.push(value);
    },
  });
  await host.start();
  cleanup.push(() => host.shutdown());
  return {
    f: harness,
    second,
    host,
    notices,
    pick: (path?: string) => {
      destination = path;
    },
  };
}

test("reviewed replacements keep their chosen root across active-root changes", async () => {
  const { host, f: testHost, second } = await setup();
  await writeFile(join(second, "other.txt"), "second outside");
  const [one, two] = host.core.conversation.workspace.folders;
  const plan = await host.handlers.replacePreview({
    rootId: one!.id,
    query: "second",
    replacement: "changed",
    paths: ["main.txt"],
  });
  await host.handlers.rootSelect({ id: two!.id });
  await expect(
    Promise.resolve().then(() =>
      host.handlers.replaceApply({ rootId: two!.id, id: plan.id }),
    ),
  ).rejects.toThrow();
  await host.handlers.replaceApply({ rootId: one!.id, id: plan.id });
  expect(await readFile(join(testHost.repo, "main.txt"), "utf8")).toContain(
    "changed",
  );
  expect(await readFile(join(second, "other.txt"), "utf8")).toBe(
    "second outside",
  );
  expect(
    (await host.handlers.replaceLatest({ rootId: one!.id }))?.paths,
  ).toEqual(["main.txt"]);
  await host.handlers.replaceUndo({ rootId: one!.id, id: plan.id });
  expect(await readFile(join(testHost.repo, "main.txt"), "utf8")).toContain(
    "second",
  );
});

test("copy refreshes file search and save-as never overwrites, cancels or escapes by filename", async () => {
  const { host, f: testHost, second, pick } = await setup();
  const rootId = host.core.conversation.workspace.folders[0]!.id;
  expect(await host.handlers.fileSearch({ rootId, query: "copy" })).toEqual([]);
  await host.handlers.fileCopy({
    from: join(testHost.repo, "main.txt"),
    to: join(testHost.repo, "copy.txt"),
  });
  expect(await host.handlers.fileSearch({ rootId, query: "copy" })).toContain(
    "copy.txt",
  );
  expect(
    await host.handlers.fileSearch({ rootId, query: "nest", folders: true }),
  ).toEqual([]);
  await host.handlers.fileCreate({
    path: join(testHost.repo, "nest"),
    directory: true,
  });
  await host.handlers.fileCreate({
    path: join(testHost.repo, "nest/leaf.txt"),
  });
  expect(
    await host.handlers.fileSearch({ rootId, query: "nest", folders: true }),
  ).toEqual(["nest/", "nest/leaf.txt"]);
  expect(
    await host.handlers.fileSearch({ rootId, query: "leaf", folders: true }),
  ).toEqual(["nest/leaf.txt"]);
  const sourcePath = join(testHost.repo, "missing.txt");
  expect(
    await host.handlers.fileSaveAs({
      sourcePath,
      text: "recover",
      suggestedName: "saved.txt",
    }),
  ).toBeNull();
  pick(second);
  await expect(
    Promise.resolve().then(() =>
      host.handlers.fileSaveAs({
        sourcePath,
        text: "recover",
        suggestedName: "../escape.txt",
      }),
    ),
  ).rejects.toThrow();
  const saved = await host.handlers.fileSaveAs({
    sourcePath,
    text: "recover",
    suggestedName: "saved.txt",
  });
  expect(saved?.path).toBe(join(second, "saved.txt"));
  await expect(
    Promise.resolve().then(() =>
      host.handlers.fileSaveAs({
        sourcePath,
        text: "overwrite",
        suggestedName: "saved.txt",
      }),
    ),
  ).rejects.toThrow();
  expect(await readFile(saved!.path, "utf8")).toBe("recover");
  const revisions = await host.handlers.fileHistoryList({ path: saved!.path });
  expect(revisions).toHaveLength(1);
  expect(
    await host.handlers.fileHistoryRead({
      path: saved!.path,
      id: revisions[0]!.id,
    }),
  ).toBe("recover");
  await rm(testHost.repo, { recursive: true });
  await expect(
    Promise.resolve().then(() =>
      host.handlers.fileSearch({ rootId, query: "copy" }),
    ),
  ).rejects.toThrow();
  await expect(
    Promise.resolve().then(() =>
      host.handlers.fileSearch({ rootId, query: "nest", folders: true }),
    ),
  ).rejects.toThrow();
  await mkdir(join(testHost.repo, "back"), { recursive: true });
  await writeFile(join(testHost.repo, "back/again.txt"), "x");
  expect(
    await host.handlers.fileSearch({ rootId, query: "back", folders: true }),
  ).toEqual(["back/", "back/again.txt"]);
});

test("Markdown and PDF attachments deliver extracted text and readers enforce workspace access", async () => {
  const { host, f: testHost } = await setup();
  const md = join(testHost.repo, "guide.md"),
    pdf = join(testHost.repo, "guide.pdf");
  await writeFile(md, "# Guide\n\nMarkdown content");
  await writeFile(pdf, fixturePdf());
  const files = await host.handlers.fileAttach({ paths: [md, pdf] });
  expect(files.map((file) => file.kind)).toEqual(["text", "text"]);
  expect(files[0]?.name).toBe("guide.md");
  expect(files[0]?.kind === "text" && files[0].text).toContain(
    "# Guide\n\nMarkdown content",
  );
  expect(files[0]?.kind === "text" && files[0].text).toContain(
    JSON.stringify(md),
  );
  expect(files[1]?.name).toBe("guide.pdf");
  expect(files[1]?.kind === "text" && files[1].text).toContain(
    "CodeBun document fixture",
  );
  expect(await host.handlers.readFileBase64({ path: pdf })).toBe(
    fixturePdf().toString("base64"),
  );
  expect(await host.handlers.extractDocumentText({ path: pdf })).toMatchObject({
    pages: 2,
    truncated: false,
  });
  await expect(
    Promise.resolve().then(() =>
      host.handlers.extractDocumentText({
        path: join(testHost.directory, "outside.pdf"),
      }),
    ),
  ).rejects.toThrow();
});

test("browser settings and installer instance survive conversation switches", async () => {
  const { host, f: testHost } = await setup();
  expect(await host.handlers.browserStatus(undefined)).toMatchObject({
    state: "absent",
    enabled: false,
  });
  await host.handlers.setBrowser({ enabled: true });
  const service = host.core.infrastructure.sessionTools.find((tool) => tool instanceof Lightpanda);
  expect(service).toBeDefined();
  await host.handlers.workspaceOpen({ path: testHost.repo });
  expect(host.core.infrastructure.sessionTools).toContain(service!);
  expect(await host.handlers.browserStatus(undefined)).toMatchObject({
    state: "absent",
    enabled: true,
  });
  await host.handlers.setBrowser({ enabled: false });
  expect(await host.handlers.browserStatus(undefined)).toMatchObject({
    enabled: false,
  });
});

test("one unreadable document retains its file reference without rejecting the selection", async () => {
  const { host, f: testHost, notices } = await setup();
  const md = join(testHost.repo, "large.md");
  const pdf = join(testHost.repo, "protected.pdf");
  const valid = join(testHost.repo, "valid.md");
  await writeFile(md, "x".repeat(500_001));
  await writeFile(pdf, fixturePdf(true));
  await writeFile(valid, "# Read me");
  const attachments = await host.handlers.fileAttach({
    paths: [md, pdf, valid],
  });
  expect(attachments.map((attachment) => attachment.kind)).toEqual([
    "file",
    "file",
    "text",
  ]);
  expect(attachments[0]).toMatchObject({ path: md });
  expect(attachments[1]).toMatchObject({ path: pdf });
  expect(notices).toHaveLength(2);
});
