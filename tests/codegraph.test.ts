import { expect, spyOn, test } from "bun:test";
import { t } from "../src/i18n/core";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  Codegraph,
  assetName,
  hasCodegraph,
  type CodegraphOptions,
} from "../src/adapters/codegraph";
import type { EngineId, SessionOptions } from "../src/domain/types";

const asset = "codegraph-linux-x64.tar.gz";
const archiveRoot = "codegraph-linux-x64";
const shellVersion = (version = "1.6.2") =>
  `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\nexit 9\n`;
type TarEntry = { name: string; content?: string; kind?: string };

function tar(entries: TarEntry[]) {
  const parts: Buffer[] = [];
  for (const { name, content = "", kind = "0" } of entries) {
    const body = Buffer.from(content);
    const tarHeader = Buffer.alloc(512);
    tarHeader.write(name, 0, 100);
    tarHeader.write("0000755\0", 100);
    tarHeader.write("0000000\0", 108);
    tarHeader.write("0000000\0", 116);
    tarHeader.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    tarHeader.write("00000000000\0", 136);
    tarHeader.fill(32, 148, 156);
    tarHeader.write(kind, 156);
    tarHeader.write("ustar\0", 257);
    tarHeader.write("00", 263);
    const sum = tarHeader.reduce((a, b) => a + b, 0);
    tarHeader.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(tarHeader, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
const bundle = (version = "1.6.2") =>
  tar([
    { name: `${archiveRoot}/bin/codegraph`, content: shellVersion(version) },
  ]);

async function setup(extra: CodegraphOptions = {}) {
  const temporary = await mkdtemp(join(tmpdir(), "codebun-codegraph-test-"));
  const home = join(temporary, "home");
  const root = join(temporary, "project ' with spaces $() ;");
  const other = join(temporary, "other");
  const dir = join(temporary, "state/codegraph");
  await Promise.all([mkdir(home), mkdir(root), mkdir(other)]);
  const preferences = new Map<string, string>();
  const store = {
    preference: (key: string) => preferences.get(key),
    setPreference: (key: string, value: string) => {
      preferences.set(key, value);
    },
  };
  const options: CodegraphOptions = {
    dir,
    home,
    executable: null,
    platform: "linux",
    arch: "x64",
    versionTimeoutMs: 2000,
    ...extra,
  };
  const codegraph = new Codegraph(store, options);
  const session = (cwd = root): SessionOptions => ({
    actorId: "test",
    cwd,
    originCwd: root,
    roots: [cwd],
    mode: "code",
    instructions: "Base",
  });
  return {
    temporary,
    home,
    root,
    other,
    dir,
    preferences,
    store,
    options,
    codegraph,
    session,
    done: async () => {
      await codegraph.shutdown();
      await rm(temporary, { recursive: true, force: true });
    },
  };
}

async function executable(path: string, body = shellVersion()) {
  await writeFile(path, body, { mode: 0o755 });
  return path;
}
async function database(root: string, state: string | null = "complete") {
  await mkdir(join(root, ".codegraph"), { recursive: true });
  const db = new Database(join(root, ".codegraph/codegraph.db"));
  db.exec(
    "CREATE TABLE nodes (id TEXT); CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT);",
  );
  if (state !== null)
    db.query("INSERT INTO project_metadata VALUES ('index_state', ?)").run(
      state,
    );
  db.close();
}
async function incompleteDatabase(root: string, kind: string) {
  await mkdir(join(root, ".codegraph"), { recursive: true });
  const path = join(root, ".codegraph/codegraph.db");
  if (["empty", "foreign", "short-foreign"].includes(kind)) {
    await writeFile(
      path,
      kind === "empty"
        ? ""
        : kind === "short-foreign"
          ? "x"
          : "not SQLite\n".repeat(100),
    );
  } else if (["schemaless", "old", "damaged", "no-nodes"].includes(kind)) {
    const db = new Database(path);
    db.exec(
      kind === "old" || kind === "damaged"
        ? "CREATE TABLE nodes (id TEXT)"
        : kind === "no-nodes"
          ? "CREATE TABLE project_metadata (key TEXT PRIMARY KEY,value TEXT); INSERT INTO project_metadata VALUES ('index_state','complete')"
          : "PRAGMA user_version = 1",
    );
    db.close();
    if (kind === "damaged") {
      const bytes = await readFile(path);
      bytes.fill(0x5a, 100, 3100);
      await writeFile(path, bytes);
    }
  } else {
    await database(root, kind === "unmarked" ? null : kind);
  }
}
async function waitUntil(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 3000;
  while (!(await predicate())) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for test operation");
    await Bun.sleep(5);
  }
}

test("uninstall disables future sessions, preserves project indexes and keeps runtime already handed to sessions", async () => {
  const server = releaseServer();
  const harness = await setup(server.options);
  try {
    await harness.codegraph.install();
    await database(harness.root);
    await harness.codegraph.setEnabled(true);
    const running = harness.session();
    await harness.codegraph.prepare(running, "codex");
    const previous = structuredClone(running);
    expect(running.mcp?.codegraph).toBeDefined();
    const runtime = running.mcp!.codegraph!.command;
    expect(runtime).toBeDefined();
    await harness.codegraph.install();
    await writeFile(join(harness.dir, "keep.txt"), "unrelated");
    const index = await readFile(join(harness.root, ".codegraph/codegraph.db"));
    const changes: unknown[] = [];
    harness.codegraph.onChange((status) => changes.push(status));
    expect(await harness.codegraph.uninstall()).toEqual({ state: "absent", enabled: false });
    expect((await readdir(harness.dir)).sort()).toEqual(["keep.txt", "versions"]);
    expect(await readdir(join(harness.dir, "versions"))).toHaveLength(1);
    expect(await Bun.file(runtime!).text()).toBe(shellVersion());
    expect(await readFile(join(harness.root, ".codegraph/codegraph.db"))).toEqual(index);
    expect((await harness.codegraph.status(harness.root)).project?.state).toBe("ready");
    expect(running).toEqual(previous);
    const next = harness.session();
    await harness.codegraph.prepare(next, "codex");
    expect(next.mcp).toBeUndefined();
    expect(changes).toEqual([{ state: "absent", enabled: false }]);
    expect(await harness.codegraph.uninstall()).toEqual({ state: "absent", enabled: false });
  } finally { server.stop(); await harness.done(); }
});

test("uninstall deletes all managed CodeGraph bundles when none has been handed to a session", async () => {
  const server = releaseServer();
  const harness = await setup(server.options);
  try {
    await harness.codegraph.install();
    await harness.codegraph.setEnabled(true);
    expect(await harness.codegraph.uninstall()).toEqual({ state: "absent", enabled: false });
    expect(await readdir(harness.dir)).toEqual([]);
  } finally { server.stop(); await harness.done(); }
});

test("uninstall in another instance respects process leases from existing sessions", async () => {
  const server = releaseServer();
  const harness = await setup(server.options);
  const other = new Codegraph(harness.store, harness.options);
  try {
    await harness.codegraph.install();
    await database(harness.root);
    await harness.codegraph.setEnabled(true);
    const session = harness.session();
    await harness.codegraph.prepare(session, "codex");
    const runtime = session.mcp!.codegraph!.command!;
    expect(await other.uninstall()).toEqual({ state: "absent", enabled: false });
    expect(await Bun.file(runtime).text()).toBe(shellVersion());
    expect((await harness.codegraph.status()).enabled).toBe(false);
  } finally { server.stop(); await other.shutdown(); await harness.done(); }
});

test("uninstall collects managed bundles whose process leases have expired", async () => {
  const server = releaseServer();
  const harness = await setup(server.options);
  try {
    await harness.codegraph.install();
    const found = await harness.codegraph.detect();
    const directory = join(found!.executable, "../..");
    await writeFile(join(directory, ".codebun-session-2147483647"), "");
    await writeFile(join(directory, ".codebun-session-0"), "");
    expect(await harness.codegraph.uninstall()).toEqual({ state: "absent", enabled: false });
    expect(await readdir(harness.dir)).toEqual([]);
  } finally { server.stop(); await harness.done(); }
});

test("uninstall refuses CodeGraph on PATH without changing its files or preference", async () => {
  const harness = await setup();
  try {
    harness.options.executable = await executable(join(harness.temporary, "personal-codegraph"));
    await harness.codegraph.setEnabled(true);
    await expect(harness.codegraph.uninstall()).rejects.toThrow(t("extensions.pathOwned", { name: "CodeGraph" }));
    expect(await readFile(harness.options.executable, "utf8")).toBe(shellVersion());
    expect(harness.codegraph.enabled).toBe(true);
  } finally { await harness.done(); }
});

test("uninstall removes managed CodeGraph but leaves the PATH fallback off", async () => {
  const server = releaseServer();
  const harness = await setup(server.options);
  try {
    await harness.codegraph.install();
    harness.options.executable = await executable(join(harness.temporary, "personal-codegraph"), shellVersion("2.0.0"));
    await harness.codegraph.setEnabled(true);
    expect(await harness.codegraph.uninstall()).toMatchObject({ state: "ready", source: "path", enabled: false, version: "2.0.0" });
    expect(await Bun.file(harness.options.executable).exists()).toBe(true);
    expect(await Bun.file(harness.codegraph.managedPath).exists()).toBe(false);
  } finally { server.stop(); await harness.done(); }
});

test("uninstall refuses an active CodeGraph download until it is cancelled", async () => {
  const server = releaseServer(bundle(), { slow: true });
  const harness = await setup(server.options);
  const installing = harness.codegraph.install();
  try {
    await waitUntil(() => server.requests.some((path) => path.startsWith("/download/")));
    await expect(harness.codegraph.uninstall()).rejects.toThrow(t("extensions.cancelBeforeUninstall", { name: "CodeGraph" }));
    harness.codegraph.cancelInstall();
    await installing;
    expect(await harness.codegraph.uninstall()).toEqual({ state: "absent", enabled: false });
  } finally { await harness.codegraph.shutdown(); server.stop(); await harness.done(); }
});

test("uninstall is shared, blocks concurrent installation and is drained before shutdown", async () => {
  const harness = await setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const detect = spyOn(harness.codegraph, "detect").mockImplementationOnce(async () => { await held; return undefined; });
  try {
    const removing = harness.codegraph.uninstall();
    expect(harness.codegraph.uninstall()).toBe(removing);
    await expect(harness.codegraph.install()).rejects.toThrow(t("extensions.uninstalling", { name: "CodeGraph" }));
    let closed = false;
    const closing = harness.codegraph.shutdown().then(() => { closed = true; });
    await Bun.sleep(5);
    expect(closed).toBe(false);
    release();
    await removing;
    await closing;
    expect(closed).toBe(true);
  } finally { release(); detect.mockRestore(); await harness.done(); }
});

test("uninstall never follows the managed current symlink outside the managed directory", async () => {
  const harness = await setup();
  try {
    const external = join(harness.temporary, "external");
    await mkdir(join(external, "bin"), { recursive: true });
    const binary = await executable(join(external, "bin/codegraph"));
    await mkdir(harness.dir, { recursive: true });
    await symlink(external, join(harness.dir, "current"));
    expect(await harness.codegraph.uninstall()).toEqual({ state: "absent", enabled: false });
    expect(await Bun.file(binary).exists()).toBe(true);
  } finally { await harness.done(); }
});

function releaseServer(
  body = bundle(),
  opts: {
    digest?: string | null;
    size?: number;
    contentLength?: number;
    slow?: boolean;
    url?: string;
    tag?: string;
  } = {},
) {
  const requests: string[] = [];
  let cancelled = false;
  const digest = createHash("sha256").update(body).digest("hex");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/latest")
        return Response.json({
          tag_name: opts.tag ?? "v1.6.2",
          assets: [
            {
              name: asset,
              size: opts.size ?? body.length,
              browser_download_url:
                opts.url ??
                `http://127.0.0.1:${server.port}/download/v1.6.2/${asset}`,
              ...(opts.digest === null
                ? {}
                : { digest: opts.digest ?? `sha256:${digest}` }),
            },
          ],
        });
      if (path.startsWith("/download/")) {
        const headers = {
          "content-length": String(opts.contentLength ?? body.length),
        };
        if (opts.slow)
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(body.subarray(0, 10));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers },
          );
        return new Response(new Uint8Array(body), { headers });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    requests,
    get cancelled() {
      return cancelled;
    },
    options: {
      releaseUrl: `${base}/latest`,
      downloadPrefix: `${base}/download/`,
    },
    stop: () => server.stop(true),
  };
}

async function fakeCli(
  harness: Awaited<ReturnType<typeof setup>>,
  opts: {
    hang?: boolean;
    fail?: boolean;
    state?: string;
    writeIndex?: boolean;
    stdout?: string;
    stderr?: string;
  } = {},
) {
  const log = join(harness.temporary, "calls.jsonl");
  const path = join(harness.temporary, "codegraph");
  await executable(
    path,
    `#!${process.execPath}\nimport {Database} from 'bun:sqlite';\nimport {appendFileSync,mkdirSync,writeSync} from 'node:fs';\nimport {join} from 'node:path';\nconst a=process.argv.slice(2);\nif(a[0]==='--version'){console.log('1.6.2');process.exit(0)}\nappendFileSync(${JSON.stringify(log)},JSON.stringify({args:a,cwd:process.cwd(),env:Object.fromEntries(Object.entries(process.env).filter(([k])=>k.startsWith('CODEGRAPH_')||k==='DO_NOT_TRACK'))})+'\\n');\nif(${!!opts.hang})setInterval(()=>{},1000);\nelse {const r=a[1];if(!r.startsWith(${JSON.stringify(harness.temporary + "/")}))process.exit(91);if(${opts.writeIndex !== false}){mkdirSync(join(r,'.codegraph'),{recursive:true});const d=new Database(join(r,'.codegraph/codegraph.db'));d.exec("CREATE TABLE IF NOT EXISTS nodes (id TEXT);CREATE TABLE IF NOT EXISTS project_metadata (key TEXT PRIMARY KEY,value TEXT);");d.query("INSERT OR REPLACE INTO project_metadata VALUES('index_state',?)").run(${JSON.stringify(opts.state ?? (opts.fail ? "failed" : "complete"))});d.close();}writeSync(1,${JSON.stringify(opts.stdout ?? "")});writeSync(2,${JSON.stringify(opts.stderr ?? "")});process.exit(${opts.fail ? 7 : 0});}\n`,
  );
  harness.options.executable = path;
  return {
    path,
    log,
    calls: async () =>
      JSON.parse((await readFile(log, "utf8")).trim().split("\n").at(-1)!),
  };
}

test("platform mapping is official; native Windows reports unsupported", async () => {
  expect(assetName("linux", "x64")).toBe(asset);
  expect(assetName("linux", "arm64")).toBe("codegraph-linux-arm64.tar.gz");
  expect(assetName("darwin", "x64")).toBe("codegraph-darwin-x64.tar.gz");
  expect(assetName("darwin", "arm64")).toBe("codegraph-darwin-arm64.tar.gz");
  expect(assetName("win32", "x64")).toBeUndefined();
  expect(assetName("linux", "ia32")).toBeUndefined();
  const harness = await setup({ platform: "win32" });
  try {
    expect((await harness.codegraph.status()).state).toBe("unsupported");
  } finally {
    await harness.done();
  }
});

test("status/toggle/prepare do not download or initialize, and preference starts off", async () => {
  let downloads = 0;
  const harness = await setup({
    fetch: (async () => {
      downloads++;
      throw new Error("unexpected network");
    }) as any,
  });
  try {
    expect(await harness.codegraph.status(harness.root)).toMatchObject({
      state: "absent",
      enabled: false,
      project: { state: "absent", root: harness.root },
    });
    await harness.codegraph.setEnabled(true);
    const options = harness.session();
    await harness.codegraph.prepare(options, "codex");
    expect(options.mcp).toBeUndefined();
    expect(downloads).toBe(0);
    expect(harness.preferences.get("codegraph")).toBe("1");
    expect(await readdir(harness.root)).toEqual([]);
  } finally {
    await harness.done();
  }
});

test("PATH binary is probed and cached; replacement and lost execute permission invalidate it", async () => {
  const harness = await setup();
  try {
    harness.options.executable = await executable(join(harness.temporary, "codegraph"));
    expect(await harness.codegraph.status()).toMatchObject({
      state: "ready",
      source: "path",
      version: "1.6.2",
      enabled: false,
    });
    await writeFile(harness.options.executable, shellVersion("1.6.3"));
    expect((await harness.codegraph.status()).version).toBe("1.6.3");
    await chmod(harness.options.executable, 0o644);
    expect((await harness.codegraph.status()).state).toBe("absent");
  } finally {
    await harness.done();
  }
});

test("managed install verifies compressed digest, extracts, checks version and atomically publishes metadata", async () => {
  const server = releaseServer();
  const harness = await setup(server.options);
  const statuses: string[] = [];
  harness.codegraph.onChange((status) => {
    statuses.push(status.state);
  });
  harness.codegraph.onChange(() => {
    throw new Error("view failed");
  });
  try {
    const pending = harness.codegraph.install();
    expect(harness.codegraph.install()).toBe(pending);
    expect((await harness.codegraph.status()).state).toBe("installing");
    expect(await pending).toMatchObject({
      state: "ready",
      enabled: false,
      source: "managed",
      version: "1.6.2",
    });
    const found = await harness.codegraph.detect();
    expect(found!.executable).toContain("/versions/1.6.2-");
    const metadata = JSON.parse(
      await readFile(join(found!.executable, "../../install.json"), "utf8"),
    );
    expect(metadata).toMatchObject({ version: "1.6.2", tag: "v1.6.2", asset });
    expect(metadata.sha256).toHaveLength(64);
    expect((await readdir(harness.dir)).sort()).toEqual(["current", "versions"]);
    expect(statuses).toContain("installing");
    expect(statuses.at(-1)).toBe("ready");
    expect(server.requests).toEqual(["/latest", `/download/v1.6.2/${asset}`]);
  } finally {
    server.stop();
    await harness.done();
  }
});

for (const [name, opts, code] of [
  ["missing digest", { digest: null }, "no-digest"],
  ["wrong digest", { digest: `sha256:${"0".repeat(64)}` }, "checksum"],
  ["foreign URL", { url: "https://evil.example/codegraph.tar.gz" }, "release"],
  ["wrong tag", { tag: "v2.0.0" }, "release"],
  ["invalid size", { size: -1 }, "release"],
] as const)
  test(`installer rejects ${name}, cleans staging and never enables`, async () => {
    const server = releaseServer(bundle(), opts);
    const harness = await setup(server.options);
    try {
      expect(await harness.codegraph.install()).toMatchObject({
        state: "error",
        enabled: false,
        error: { code },
      });
      expect(
        (await readdir(harness.dir).catch(() => [])).filter((name) =>
          name.startsWith(".install-"),
        ),
      ).toEqual([]);
      expect((await harness.codegraph.status()).source).toBeUndefined();
      if (code === "no-digest") expect(server.requests).toEqual(["/latest"]);
    } finally {
      server.stop();
      await harness.done();
    }
  });

test("installer enforces declared/download limits and version matches its release", async () => {
  const server = releaseServer(bundle("9.9.9"));
  const harness = await setup(server.options);
  try {
    expect((await harness.codegraph.install()).error?.code).toBe("version");
    harness.options.maxDownloadBytes = 10;
    expect((await harness.codegraph.install()).error?.code).toBe("release");
  } finally {
    server.stop();
    await harness.done();
  }
});

for (const [name, payload] of [
  [
    "parent traversal",
    tar([{ name: `${archiveRoot}/../../escaped`, content: "bad" }]),
  ],
  ["symlink", tar([{ name: `${archiveRoot}/lib`, kind: "2" }])],
  [
    "foreign top-level",
    tar([{ name: "evil/bin/codegraph", content: shellVersion() }]),
  ],
  ["truncated tar", gzipSync(Buffer.alloc(512))],
  ["invalid gzip", Buffer.from("not an archive")],
] as const)
  test(`installer rejects ${name} before executing or publishing`, async () => {
    const server = releaseServer(payload);
    const harness = await setup(server.options);
    try {
      expect((await harness.codegraph.install()).error?.code).toBe("archive");
      expect(await readdir(harness.dir)).toEqual([]);
      expect(await Bun.file(join(harness.temporary, "escaped")).exists()).toBe(false);
    } finally {
      server.stop();
      await harness.done();
    }
  });

test("extraction bytes and entry counts are bounded", async () => {
  const server = releaseServer();
  const harness = await setup({ ...server.options, maxExtractedBytes: 1024 });
  try {
    expect((await harness.codegraph.install()).error?.code).toBe("archive");
    harness.options.maxExtractedBytes = undefined;
    harness.options.maxArchiveEntries = 0;
    expect((await harness.codegraph.install()).error?.code).toBe("archive");
  } finally {
    server.stop();
    await harness.done();
  }
});

test("cancel and shutdown stop in-flight HTTP downloads, remove staging, preserve prior installation", async () => {
  const good = releaseServer();
  const slow = releaseServer(bundle(), { slow: true });
  const harness = await setup(good.options);
  try {
    await harness.codegraph.install();
    const previous = (await harness.codegraph.detect())!.executable;
    Object.assign(harness.options, slow.options);
    const pending = harness.codegraph.install();
    await waitUntil(() =>
      slow.requests.some((path) => path.startsWith("/download")),
    );
    harness.codegraph.cancelInstall();
    expect(await pending).toMatchObject({
      state: "ready",
      path: previous,
      error: { code: "cancelled" },
    });
    expect((await readdir(harness.dir)).sort()).toEqual(["current", "versions"]);
    const second = harness.codegraph.install();
    await waitUntil(
      () =>
        slow.requests.filter((path) => path.startsWith("/download")).length ===
        2,
    );
    await harness.codegraph.shutdown();
    expect((await second).error?.code).toBe("cancelled");
    expect((await harness.codegraph.detect())!.executable).toBe(previous);
  } finally {
    good.stop();
    slow.stop();
    await harness.done();
  }
});

test("installation deadline interrupts a hung release lookup", async () => {
  const harness = await setup({
    installTimeoutMs: 25,
    fetch: ((_: any, init: any) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(init.signal.reason),
          { once: true },
        );
      })) as any,
  });
  try {
    expect(await harness.codegraph.install()).toMatchObject({
      state: "error",
      error: { code: "network" },
    });
  } finally {
    await harness.done();
  }
});

test("prepare isolates exact active root, preserves other MCPs and changes only session options", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness);
    await database(harness.root);
    await database(harness.other);
    await harness.codegraph.setEnabled(true);
    const first = harness.session();
    first.mcp = {
      existing: {
        type: "stdio",
        command: "/own/server",
        args: [],
        env: { OWN: "1" },
      },
    };
    const second = harness.session(harness.other);
    await harness.codegraph.prepare(first, "codex");
    await harness.codegraph.prepare(second, "claude");
    expect(first.mcp!.existing!.env).toEqual({ OWN: "1" });
    expect(first.mcp!.codegraph!.args).toEqual([
      "serve",
      "--mcp",
      "--path",
      harness.root,
    ]);
    expect(second.mcp!.codegraph!.args).toEqual([
      "serve",
      "--mcp",
      "--path",
      harness.other,
    ]);
    expect(first.mcp!.codegraph!.env).toMatchObject({
      CODEGRAPH_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      CODEGRAPH_NO_DAEMON: "0",
      CODEGRAPH_QUERY_POOL_SIZE: "3",
      CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: "60000",
    });
    expect(first.roots).toEqual([harness.root]);
    expect(first.mode).toBe("code");
    expect(await readdir(harness.root)).toEqual([".codegraph"]);
    expect(await readdir(harness.home)).toEqual([]);
    expect(await Bun.file(join(harness.temporary, "calls.jsonl")).exists()).toBe(
      false,
    );
  } finally {
    await harness.done();
  }
});

test("prepare skips disabled, missing, empty, partial, foreign and symlinked indexes; never falls back to origin", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness);
    await database(harness.root);
    const disabled = harness.session();
    await harness.codegraph.prepare(disabled, "claude");
    expect(disabled.mcp).toBeUndefined();
    await harness.codegraph.setEnabled(true);
    const missing = harness.session(harness.other);
    await harness.codegraph.prepare(missing, "codex");
    expect(missing.mcp).toBeUndefined();
    await mkdir(join(harness.other, ".codegraph"));
    await writeFile(join(harness.other, ".codegraph/codegraph.db"), "");
    expect((await harness.codegraph.status(harness.other)).project!.state).toBe("absent");
    await rm(join(harness.other, ".codegraph"), { recursive: true });
    await database(harness.other, "indexing");
    const partial = harness.session(harness.other);
    await harness.codegraph.prepare(partial, "codex");
    expect(partial.mcp).toBeUndefined();
    await rm(join(harness.other, ".codegraph"), { recursive: true });
    await symlink(join(harness.root, ".codegraph"), join(harness.other, ".codegraph"));
    const linked = harness.session(harness.other);
    await harness.codegraph.prepare(linked, "codex");
    expect(linked.mcp).toBeUndefined();
    expect((await harness.codegraph.status(harness.other)).project!.error?.code).toBe(
      "root",
    );
  } finally {
    await harness.done();
  }
});

test("user-defined CodeGraph is recognized by name, binary, npm package and JS launcher", () => {
  expect(hasCodegraph({ CodeGraph: { url: "http://own" } })).toBe(true);
  expect(hasCodegraph({ own: { command: "/own/codegraph" } })).toBe(true);
  expect(
    hasCodegraph({
      own: {
        command: "npx",
        args: ["-y", "@colbymchenry/codegraph@1.6.2", "serve", "--mcp"],
      },
    }),
  ).toBe(true);
  expect(
    hasCodegraph({
      own: { command: "node", args: ["/own/dist/bin/codegraph.js", "serve"] },
    }),
  ).toBe(true);
  expect(hasCodegraph({ unrelated: { command: "server", args: [] } })).toBe(
    false,
  );
});

for (const [engine, filename, content] of [
  [
    "codex",
    ".codex/config.toml",
    '[mcp_servers.mygraph]\ncommand="/own/codegraph"\n',
  ],
  [
    "claude",
    ".claude.json",
    '{"projects":{ROOT:{"mcpServers":{"codegraph":{"url":"http://own"}}}}}',
  ],
  [
    "cursor",
    ".cursor/mcp.json",
    '{"mcpServers":{"own":{"command":"npx","args":["@colbymchenry/codegraph"]}}}',
  ],
  [
    "antigravity",
    ".gemini/antigravity/mcp_config.json",
    '{"mcpServers":{"codegraph":{"command":"own"}}}',
  ],
] as const)
  test(`preserves ${engine} own config without replacing a user server`, async () => {
    const harness = await setup();
    try {
      await fakeCli(harness);
      await database(harness.root);
      await harness.codegraph.setEnabled(true);
      const path = join(harness.home, filename);
      await mkdir(join(path, ".."), { recursive: true });
      const source = content.replace("ROOT", JSON.stringify(harness.root));
      await writeFile(path, source);
      const session = harness.session();
      await harness.codegraph.prepare(session, engine as EngineId);
      expect(session.mcp).toBeUndefined();
      expect(await readFile(path, "utf8")).toBe(source);
    } finally {
      await harness.done();
    }
  });

test("preserves session aliases and project-layer configs from origin worktree", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness);
    await database(harness.other);
    await harness.codegraph.setEnabled(true);
    const alias = harness.session(harness.other);
    const own = {
      type: "stdio" as const,
      command: "npx",
      args: ["@colbymchenry/codegraph"],
    };
    alias.mcp = { own };
    await harness.codegraph.prepare(alias, "codex");
    expect(alias.mcp).toEqual({ own });
    await writeFile(
      join(harness.root, ".mcp.json"),
      '{"mcpServers":{"codegraph":{"command":"own"}}}',
    );
    const project = harness.session(harness.other);
    await harness.codegraph.prepare(project, "claude");
    expect(project.mcp).toBeUndefined();
  } finally {
    await harness.done();
  }
});

test("explicit initialize uses safe argv/env, is scoped to root, and does not enable the extension", async () => {
  const harness = await setup();
  try {
    const cli = await fakeCli(harness);
    expect((await harness.codegraph.status(harness.root)).project!.state).toBe("absent");
    const pending = harness.codegraph.initialize(harness.root);
    expect(harness.codegraph.initialize(harness.root)).toBe(pending);
    expect(await pending).toMatchObject({
      enabled: false,
      project: { root: harness.root, state: "ready" },
    });
    const call = await cli.calls();
    expect(call.args).toEqual(["init", harness.root, "--yes"]);
    expect(call.cwd).toBe(harness.root);
    expect(call.env).toMatchObject({
      CODEGRAPH_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      CODEGRAPH_NO_WATCH: "0",
      CODEGRAPH_FORCE_WATCH: "1",
      CODEGRAPH_DIR: ".codegraph",
    });
    expect(await readdir(harness.other)).toEqual([]);
    expect(await readdir(harness.home)).toEqual([]);
    await harness.codegraph.initialize(harness.root);
    expect((await cli.calls()).args).toEqual(["sync", harness.root, "--quiet"]);
  } finally {
    await harness.done();
  }
});

test("partial index recovery uses explicit index instead of init; custom files are preserved", async () => {
  const harness = await setup();
  try {
    const cli = await fakeCli(harness);
    await database(harness.root, "partial");
    const own = join(harness.root, ".codegraph/config.json");
    await writeFile(own, "user setting");
    expect((await harness.codegraph.initialize(harness.root)).project!.state).toBe("ready");
    expect((await cli.calls()).args).toEqual(["index", harness.root, "--quiet"]);
    expect(await readFile(own, "utf8")).toBe("user setting");
  } finally {
    await harness.done();
  }
});

for (const kind of [
  "empty",
  "foreign",
  "short-foreign",
  "damaged",
  "schemaless",
  "no-nodes",
  "old",
  "unmarked",
  "indexing",
  "partial",
  "failed",
])
  test(`${kind} database blocks MCP and selects recovery or rejects foreign contents without deleting data`, async () => {
    const harness = await setup();
    try {
      const cli = await fakeCli(harness, { fail: true, writeIndex: false });
      await incompleteDatabase(harness.root, kind);
      const path = join(harness.root, ".codegraph/codegraph.db");
      const before = await readFile(path);
      const own = join(harness.root, ".codegraph/config.json");
      await writeFile(own, '{"own":true}');
      const foreign = kind === "foreign" || kind === "short-foreign";
      const beforeStatus = (await harness.codegraph.status(harness.root)).project!;
      expect(beforeStatus).toMatchObject(
        foreign
          ? { state: "error", error: { code: "root" } }
          : { state: "absent", rebuild: true },
      );
      if (foreign) expect(beforeStatus.rebuild).toBeUndefined();
      await harness.codegraph.setEnabled(true);
      const session = harness.session();
      await harness.codegraph.prepare(session, "codex");
      expect(session.mcp).toBeUndefined();
      const afterStatus = (await harness.codegraph.initialize(harness.root)).project!;
      expect(afterStatus).toMatchObject(
        foreign
          ? { state: "error", error: { code: "root" } }
          : { state: "error", rebuild: true, error: { code: "index" } },
      );
      if (foreign) {
        expect(afterStatus.rebuild).toBeUndefined();
        expect(afterStatus.error!.detail).toContain("Preserve it elsewhere");
        expect(await Bun.file(cli.log).exists()).toBe(false);
      } else
        expect((await cli.calls()).args).toEqual(
          ["empty", "schemaless", "no-nodes"].includes(kind)
            ? ["init", harness.root, "--yes"]
            : ["index", harness.root, "--quiet"],
        );
      expect(await readFile(path)).toEqual(before);
      expect(await readFile(own, "utf8")).toBe('{"own":true}');
    } finally {
      await harness.done();
    }
  });

test("missing databases use init even when their directory contains user configuration", async () => {
  const harness = await setup();
  try {
    const cli = await fakeCli(harness);
    await mkdir(join(harness.root, ".codegraph"));
    const own = join(harness.root, ".codegraph/config.json");
    await writeFile(own, "own");
    expect((await harness.codegraph.status(harness.root)).project!.rebuild).toBeUndefined();
    const result = await harness.codegraph.initialize(harness.root);
    expect(result.project!.state).toBe("ready");
    expect(result.project!.rebuild).toBeUndefined();
    expect((await cli.calls()).args).toEqual(["init", harness.root, "--yes"]);
    expect(await readFile(own, "utf8")).toBe("own");
  } finally {
    await harness.done();
  }
});

test("index errors retain sanitized tails of both streams within 300 characters", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness, {
      fail: true,
      stdout:
        "old stdout ".repeat(7000) +
        "\u001b[32mUse codegraph index to retry\u001b[0m\n",
      stderr:
        "old stderr ".repeat(7000) +
        "\u001b[31mDatabase write failed\u001b[0m\r\u0000\u001b]0;untrusted title\u0007\n",
    });
    const result = await harness.codegraph.initialize(harness.root);
    expect(result.project!.state).toBe("error");
    const detail = result.project!.error!.detail!;
    expect(detail.length).toBeLessThanOrEqual(300);
    expect(detail).toContain("exit 7");
    expect(detail).toContain("stderr:");
    expect(detail).toContain("Database write failed");
    expect(detail).toContain("stdout:");
    expect(detail).toEndWith("Use codegraph index to retry");
    expect(detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(detail).not.toContain("untrusted title");
    expect(detail).not.toContain("[31m");
  } finally {
    await harness.done();
  }
});

test("a successful CLI exit with an incomplete marker reports incomplete index instead of exit 0 failure", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness, {
      state: "partial",
      stdout: "Index is PARTIAL; re-run codegraph index",
    });
    expect((await harness.codegraph.initialize(harness.root)).project).toMatchObject({
      state: "error",
      rebuild: true,
      error: { code: "index" },
    });
    const detail = (await harness.codegraph.status(harness.root)).project!.error!.detail!;
    expect(detail).toContain("without a complete index");
    expect(detail).toContain("Index is PARTIAL");
    expect(detail).not.toContain("exit 0");
    await harness.codegraph.setEnabled(true);
    const session = harness.session();
    await harness.codegraph.prepare(session, "codex");
    expect(session.mcp).toBeUndefined();
    const cli = await fakeCli(harness);
    expect((await harness.codegraph.initialize(harness.root)).project!.state).toBe("ready");
    expect((await cli.calls()).args).toEqual(["index", harness.root, "--quiet"]);
    expect((await harness.codegraph.status(harness.root)).project!.error).toBeUndefined();
  } finally {
    await harness.done();
  }
});

test("completion by another client clears the historical readiness veto without running the CLI", async () => {
  let downloads = 0;
  const harness = await setup({
    fetch: (async () => {
      downloads++;
      throw new Error("unexpected network");
    }) as any,
  });
  try {
    const cli = await fakeCli(harness, { fail: true });
    expect((await harness.codegraph.initialize(harness.root)).project!.state).toBe("error");
    const calls = await readFile(cli.log, "utf8");
    const db = new Database(join(harness.root, ".codegraph/codegraph.db"));
    db.exec(
      "UPDATE project_metadata SET value='complete' WHERE key='index_state'",
    );
    db.close();
    const result = await harness.codegraph.status(harness.root);
    expect(result.project).toMatchObject({
      state: "ready",
      error: { code: "index" },
    });
    expect(result.project!.rebuild).toBeUndefined();
    await harness.codegraph.setEnabled(true);
    const session = harness.session();
    await harness.codegraph.prepare(session, "codex");
    expect(session.mcp!.codegraph).toBeDefined();
    expect(await readFile(cli.log, "utf8")).toBe(calls);
    expect(downloads).toBe(0);
    const changed = new Database(join(harness.root, ".codegraph/codegraph.db"));
    changed.exec(
      "UPDATE project_metadata SET value='partial' WHERE key='index_state'",
    );
    changed.close();
    expect((await harness.codegraph.status(harness.root)).project).toMatchObject({
      state: "error",
      rebuild: true,
    });
    const partial = harness.session();
    await harness.codegraph.prepare(partial, "codex");
    expect(partial.mcp).toBeUndefined();
  } finally {
    await harness.done();
  }
});

test("an externally completed database is ready even without an installed CLI and preserves session aliases", async () => {
  const harness = await setup();
  try {
    expect((await harness.codegraph.initialize(harness.root)).project!.error!.code).toBe(
      "not-installed",
    );
    await database(harness.root);
    expect(await harness.codegraph.status(harness.root)).toMatchObject({
      state: "absent",
      project: { state: "ready" },
    });
    await harness.codegraph.setEnabled(true);
    const session = harness.session();
    session.mcp = {
      own: { type: "stdio", command: "/own/codegraph", args: [] },
    };
    const before = structuredClone(session);
    await harness.codegraph.prepare(session, "codex");
    expect(session).toEqual(before);
    expect((await harness.codegraph.status(harness.root)).project!.rebuild).toBeUndefined();
  } finally {
    await harness.done();
  }
});

test("a CLI failure after persisting complete retains the attempt error and trusts current database readiness", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness, {
      fail: true,
      state: "complete",
      stderr: "Post-index cleanup failed",
    });
    const result = await harness.codegraph.initialize(harness.root);
    expect(result.project).toMatchObject({
      state: "ready",
      error: { code: "index" },
    });
    expect(result.project!.error!.detail).toContain(
      "Post-index cleanup failed",
    );
    expect(result.project!.rebuild).toBeUndefined();
    await harness.codegraph.setEnabled(true);
    const session = harness.session();
    await harness.codegraph.prepare(session, "codex");
    expect(session.mcp!.codegraph).toBeDefined();
  } finally {
    await harness.done();
  }
});

test("init failure and cancellation never mark their partial graph ready or inject MCP", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness, { fail: true });
    expect((await harness.codegraph.initialize(harness.root)).project).toMatchObject({
      state: "error",
      error: { code: "index" },
    });
    await harness.codegraph.setEnabled(true);
    const failed = harness.session();
    await harness.codegraph.prepare(failed, "codex");
    expect(failed.mcp).toBeUndefined();
    await rm(join(harness.root, ".codegraph"), { recursive: true });
    await rm(join(harness.temporary, "calls.jsonl"));
    const cli = await fakeCli(harness, { hang: true });
    const pending = harness.codegraph.initialize(harness.root);
    await waitUntil(() => Bun.file(cli.log).exists());
    harness.codegraph.cancelInitialize(harness.root);
    expect((await pending).project).toMatchObject({
      state: "error",
      error: { code: "cancelled" },
    });
    await fakeCli(harness);
    expect((await harness.codegraph.initialize(harness.root)).project!.state).toBe("ready");
  } finally {
    await harness.done();
  }
});

test("invalid roots and absent executable fail explicitly without writing anything", async () => {
  const harness = await setup();
  try {
    for (const root of [harness.home, "/", "relative", join(harness.temporary, "missing")])
      expect((await harness.codegraph.initialize(root)).project!.error?.code).toBe(
        "root",
      );
    expect((await harness.codegraph.initialize(harness.root)).project!.error?.code).toBe(
      "not-installed",
    );
    expect(await readdir(harness.root)).toEqual([]);
  } finally {
    await harness.done();
  }
});

test("inconsistent HTTP Content-Length is rejected without publishing", async () => {
  const body = bundle();
  const mock = (async (url: string | URL | Request) =>
    String(url).endsWith("/latest")
      ? Response.json({
          tag_name: "v1.6.2",
          assets: [
            {
              name: asset,
              size: body.length,
              digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
              browser_download_url: `https://example.test/download/v1.6.2/${asset}`,
            },
          ],
        })
      : new Response(new Uint8Array(body), {
          headers: { "content-length": "3" },
        })) as typeof fetch;
  const harness = await setup({
    fetch: mock,
    releaseUrl: "https://example.test/latest",
    downloadPrefix: "https://example.test/download/",
  });
  try {
    expect((await harness.codegraph.install()).error?.code).toBe("release");
    expect(await readdir(harness.dir)).toEqual([]);
  } finally {
    await harness.done();
  }
});

test("shutdown waits for final root status before the Store can close", async () => {
  const harness = await setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const originalStatus = harness.codegraph.status.bind(harness.codegraph);
  let reached = false;
  harness.codegraph.status = async (root) => {
    if (root) {
      reached = true;
      await held;
    }
    return originalStatus(root);
  };
  try {
    await fakeCli(harness);
    const pending = harness.codegraph.initialize(harness.root);
    await waitUntil(() => reached);
    let stopped = false;
    const shutdown = harness.codegraph.shutdown().then(() => {
      stopped = true;
    });
    await Bun.sleep(10);
    expect(stopped).toBe(false);
    release();
    await shutdown;
    expect(stopped).toBe(true);
    expect((await pending).project!.state).toBe("ready");
  } finally {
    release();
    await harness.done();
  }
});

test("cancelled refresh preserves an existing usable index and its configuration", async () => {
  const harness = await setup();
  try {
    const cli = await fakeCli(harness, { hang: true });
    await database(harness.root);
    const own = join(harness.root, ".codegraph/custom.json");
    await writeFile(own, "own");
    const pending = harness.codegraph.initialize(harness.root);
    await waitUntil(() => Bun.file(cli.log).exists());
    harness.codegraph.cancelInitialize(harness.root);
    expect((await pending).project).toMatchObject({
      state: "ready",
      error: { code: "cancelled" },
    });
    expect(await readFile(own, "utf8")).toBe("own");
  } finally {
    await harness.done();
  }
});

test("index deadline kills a hung CLI and shutdown drains the operation", async () => {
  const harness = await setup({ initializeTimeoutMs: 50 });
  try {
    await fakeCli(harness, { hang: true });
    expect((await harness.codegraph.initialize(harness.root)).project).toMatchObject({
      state: "error",
      error: { code: "index" },
    });
    await harness.codegraph.shutdown();
    expect((await harness.codegraph.status(harness.root)).project!.state).toBe("error");
  } finally {
    await harness.done();
  }
});

test("disk errors and staging metadata collisions never replace a working installation", async () => {
  const good = releaseServer();
  const collision = releaseServer(
    tar([
      { name: `${archiveRoot}/bin/codegraph`, content: shellVersion() },
      { name: `${archiveRoot}/install.json`, content: "untrusted" },
    ]),
  );
  const harness = await setup(good.options);
  try {
    expect((await harness.codegraph.install()).state).toBe("ready");
    const original = (await harness.codegraph.detect())!.executable;
    Object.assign(harness.options, collision.options);
    expect(await harness.codegraph.install()).toMatchObject({
      state: "ready",
      path: original,
      error: { code: "disk" },
    });
    expect((await readdir(harness.dir)).sort()).toEqual(["current", "versions"]);
    expect(await readdir(join(harness.dir, "versions"))).toHaveLength(1);
  } finally {
    good.stop();
    collision.stop();
    await harness.done();
  }
});

test("a hung verification process is killed by cancellation and staged archive is removed", async () => {
  const harness = await setup();
  const marker = join(harness.temporary, "probe-started");
  const payload = tar([
    {
      name: `${archiveRoot}/bin/codegraph`,
      content: `#!${process.execPath}\nawait Bun.write(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000);\n`,
    },
  ]);
  const server = releaseServer(payload);
  Object.assign(harness.options, server.options);
  try {
    const pending = harness.codegraph.install();
    await waitUntil(() => Bun.file(marker).exists());
    const pid = Number(await readFile(marker, "utf8"));
    harness.codegraph.cancelInstall();
    expect((await pending).error?.code).toBe("cancelled");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await readdir(harness.dir)).toEqual([]);
  } finally {
    server.stop();
    await harness.done();
  }
});

test("metadata is bounded and malformed releases cannot trigger an asset download", async () => {
  for (const text of ["{", " ".repeat(1024 * 1024 + 1)]) {
    let requests = 0;
    const harness = await setup({
      fetch: (async () => {
        requests++;
        return new Response(text);
      }) as any,
    });
    try {
      expect((await harness.codegraph.install()).error?.code).toBe("release");
      expect(requests).toBe(1);
      expect(await Bun.file(harness.dir).exists()).toBe(false);
    } finally {
      await harness.done();
    }
  }
});

test("failed downloads and version probes are bounded and leave no managed executable", async () => {
  const server = releaseServer(
    tar([
      {
        name: `${archiveRoot}/bin/codegraph`,
        content: `#!${process.execPath}\nconsole.log('x'.repeat(5000));\n`,
      },
    ]),
  );
  const harness = await setup(server.options);
  try {
    expect((await harness.codegraph.install()).error?.code).toBe("version");
    expect(await readdir(harness.dir)).toEqual([]);
    harness.options.fetch = (async () => {
      throw new Error("offline");
    }) as any;
    expect((await harness.codegraph.install()).error?.code).toBe("network");
  } finally {
    server.stop();
    await harness.done();
  }
});

test("a project-level Codex alias and malformed config both prevent automatic injection", async () => {
  const harness = await setup();
  try {
    await fakeCli(harness);
    await database(harness.other);
    await harness.codegraph.setEnabled(true);
    await mkdir(join(harness.root, ".codex"));
    await writeFile(
      join(harness.root, ".codex/config.toml"),
      '[mcp_servers.alias]\ncommand="node"\nargs=["/own/dist/bin/codegraph.js"]\n',
    );
    const own = harness.session(harness.other);
    await harness.codegraph.prepare(own, "codex");
    expect(own.mcp).toBeUndefined();
    await writeFile(join(harness.root, ".codex/config.toml"), "[broken");
    const malformed = harness.session(harness.other);
    await harness.codegraph.prepare(malformed, "codex");
    expect(malformed.mcp).toBeUndefined();
  } finally {
    await harness.done();
  }
});
