import { createCoordinator } from "../src/composition/local-coordinator";
import { test, expect, spyOn } from "bun:test";
import { githubRelease } from "../src/adapters/updates/github-release";
import { t } from "../src/i18n/core";
import * as fs from "node:fs/promises";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fixture, fakeAdapters, until } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { Lightpanda, assetName, hasLightpanda, type LightpandaOptions } from "../src/adapters/browser/lightpanda";
import type { PortableMcp, SessionOptions } from "../src/domain/types";

const standIn = (version = "1.0.3") => `#!/bin/sh\nif [ "$1" = version ]; then echo ${version}; exit 0; fi\nexit 3\n`;

async function setup(extra: Partial<LightpandaOptions> = {}) {
  const sandbox = await fixture();
  const home = join(sandbox.directory, "home");
  const dir = join(sandbox.directory, "state/lightpanda");
  await mkdir(home, { recursive: true });
  const store = new Store(join(sandbox.directory, "state/db"));
  const options: LightpandaOptions = { dir, home, executable: null, platform: "linux", arch: "x64", ...extra };
  const browser = new Lightpanda(store, options);
  const session = (mcp?: SessionOptions["mcp"]): SessionOptions => ({
    actorId: "a",
    cwd: sandbox.repo,
    originCwd: sandbox.repo,
    roots: [sandbox.repo],
    mode: "code",
    instructions: "Base",
    mcp,
  });
  return {
    ...sandbox,
    home,
    dir,
    store,
    options,
    browser,
    session,
    done: async () => {
      store.close();
      await sandbox.cleanup();
    },
  };
}

async function executable(directory: string, name: string, body = standIn()) {
  const path = join(directory, name);
  await writeFile(path, body);
  await chmod(path, 0o755);
  return path;
}

function releaseServer(asset: string, body: string, opts: { digest?: string | null; url?: (base: string) => string; slow?: boolean; size?: number } = {}) {
  const requests: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const sha = createHash("sha256").update(body).digest("hex");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      const path = new URL(request.url).pathname;
      requests.push(path);
      const base: string = `http://127.0.0.1:${server.port}`;
      if (path === "/releases/latest")
        return Response.json({
          tag_name: "1.0.3",
          assets: [
            {
              name: asset,
              size: opts.size ?? Buffer.byteLength(body),
              browser_download_url: opts.url ? opts.url(base) : `${base}/download/${asset}`,
              ...(opts.digest === null ? {} : { digest: opts.digest ?? `sha256:${sha}` }),
            },
          ],
        });
      if (path.startsWith("/download/")) {
        if (!opts.slow || requests.filter((p) => p.startsWith("/download/")).length > 1) return new Response(body);
        const stream = new ReadableStream({
          async pull(controller) {
            controller.enqueue(new TextEncoder().encode(body.slice(0, 10)));
            await held;
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-length": String(body.length) } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    requests,
    release: () => release(),
    options: { releaseUrl: `${base}/releases/latest`, downloadPrefix: `${base}/download/` },
    stop: () => server.stop(true),
  };
}

test("each supported OS and CPU has its official asset; Windows has none (WSL)", () => {
  expect(assetName("linux", "x64")).toBe("lightpanda-x86_64-linux");
  expect(assetName("linux", "arm64")).toBe("lightpanda-aarch64-linux");
  expect(assetName("darwin", "arm64")).toBe("lightpanda-aarch64-macos");
  expect(assetName("darwin", "x64")).toBe("lightpanda-x86_64-macos");
  expect(assetName("win32", "x64")).toBeUndefined();
  expect(assetName("linux", "ia32")).toBeUndefined();
});

test("uninstall removes only the managed browser and receipt, disables future sessions and preserves prepared ones", async () => {
  const harness = await setup();
  try {
    await mkdir(harness.dir, { recursive: true });
    await executable(harness.dir, "lightpanda");
    await writeFile(join(harness.dir, "install.json"), "{}");
    await writeFile(join(harness.dir, "keep.txt"), "unrelated");
    await harness.browser.setEnabled(true);
    const running = harness.session();
    await harness.browser.prepare(running, "codex");
    const previous = structuredClone(running);
    expect(running.mcp?.lightpanda).toBeDefined();
    const changes: unknown[] = [];
    harness.browser.onChange((status) => changes.push(status));
    expect(await harness.browser.uninstall()).toEqual({ state: "absent", enabled: false });
    expect((await readdir(harness.dir)).sort()).toEqual(["keep.txt"]);
    expect(running).toEqual(previous);
    expect(changes).toEqual([{ state: "absent", enabled: false }]);
    const next = harness.session();
    await harness.browser.prepare(next, "codex");
    expect(next.mcp).toBeUndefined();
    expect(await harness.browser.uninstall()).toEqual({ state: "absent", enabled: false });
  } finally { await harness.done(); }
});

test("uninstall refuses a browser on PATH without changing its file or preference", async () => {
  const harness = await setup();
  try {
    const userBinary = await executable(harness.directory, "personal-lightpanda");
    harness.options.executable = userBinary;
    await harness.browser.setEnabled(true);
    await expect(harness.browser.uninstall()).rejects.toThrow(t("extensions.pathOwned", { name: "Lightpanda" }));
    expect(await readFile(userBinary, "utf8")).toBe(standIn());
    expect(harness.browser.enabled).toBe(true);
  } finally { await harness.done(); }
});

test("uninstall of a managed browser leaves the PATH fallback present and off", async () => {
  const harness = await setup();
  try {
    await mkdir(harness.dir, { recursive: true });
    await executable(harness.dir, "lightpanda");
    harness.options.executable = await executable(harness.directory, "personal-lightpanda", standIn("2.0.0"));
    await harness.browser.setEnabled(true);
    expect(await harness.browser.uninstall()).toMatchObject({ state: "ready", enabled: false, source: "path", version: "2.0.0" });
    expect(await Bun.file(harness.options.executable!).exists()).toBe(true);
    expect(await Bun.file(harness.browser.managedPath).exists()).toBe(false);
  } finally { await harness.done(); }
});

test("uninstall refuses an active browser download until it is cancelled", async () => {
  const server = releaseServer("lightpanda-x86_64-linux", standIn(), { slow: true });
  const harness = await setup(server.options);
  const installing = harness.browser.install();
  try {
    await until(() => server.requests.some((path) => path.startsWith("/download/")));
    await expect(harness.browser.uninstall()).rejects.toThrow(t("extensions.cancelBeforeUninstall", { name: "Lightpanda" }));
    harness.browser.cancelInstall();
    await installing;
    expect(await harness.browser.uninstall()).toEqual({ state: "absent", enabled: false });
  } finally { server.release(); await harness.browser.shutdown(); server.stop(); await harness.done(); }
});

test("uninstall is shared, blocks concurrent installation and is drained before shutdown", async () => {
  const harness = await setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const detect = spyOn(harness.browser, "detect").mockImplementationOnce(async () => { await held; return undefined; });
  try {
    const removing = harness.browser.uninstall();
    expect(harness.browser.uninstall()).toBe(removing);
    await expect(harness.browser.install()).rejects.toThrow(t("extensions.uninstalling", { name: "Lightpanda" }));
    let closed = false;
    const closing = harness.browser.shutdown().then(() => { closed = true; });
    await Bun.sleep(5);
    expect(closed).toBe(false);
    release();
    await removing;
    await closing;
    expect(closed).toBe(true);
  } finally { release(); detect.mockRestore(); await harness.browser.shutdown(); await harness.done(); }
});

test("status: absent, unsupported, found on PATH, and off until turned on", async () => {
  const harness = await setup();
  try {
    expect(await harness.browser.status()).toEqual({ state: "absent", enabled: false });
    expect(await new Lightpanda(harness.store, { ...harness.options, platform: "win32" }).status()).toMatchObject({
      state: "unsupported",
      error: { code: "unsupported" },
    });
    const onPath = await executable(harness.directory, "lightpanda");
    const found = new Lightpanda(harness.store, { ...harness.options, executable: onPath });
    expect(await found.status()).toEqual({ state: "ready", enabled: false, source: "path", version: "1.0.3", path: onPath });
    expect((await found.setEnabled(true)).enabled).toBe(true);
    expect((await found.setEnabled(false)).enabled).toBe(false);
    const other = await executable(harness.directory, "other", "#!/bin/sh\necho hello world\n");
    expect((await new Lightpanda(harness.store, { ...harness.options, executable: other }).status()).state).toBe("absent");
  } finally {
    await harness.done();
  }
});

test("install downloads the asset, checks its SHA-256 and version, then wins over PATH", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", standIn("1.0.3"));
  try {
    harness.store.setPreference("lightpanda", "0");
    const onPath = await executable(harness.directory, "lightpanda", standIn("0.9.0"));
    const browser = new Lightpanda(harness.store, { ...harness.options, ...server.options, executable: onPath });
    const seen: string[] = [];
    browser.onChange((status) => seen.push(status.state));
    const first = browser.install();
    const second = browser.install();
    expect((await browser.status()).state).toBe("installing");
    const status = await first;
    expect(await second).toEqual(status);
    expect(status).toMatchObject({ state: "ready", source: "managed", version: "1.0.3", enabled: true, path: join(harness.dir, "lightpanda") });
    expect(harness.store.preference("lightpanda")).toBe("1");
    expect(seen).toContain("installing");
    expect(seen.at(-1)).toBe("ready");
    expect(server.requests.filter((p) => p.startsWith("/download/"))).toHaveLength(1);
    expect((await stat(join(harness.dir, "lightpanda"))).mode & 0o111).toBeTruthy();
    const record = JSON.parse(await readFile(join(harness.dir, "install.json"), "utf8"));
    expect(record).toMatchObject({ version: "1.0.3", tag: "1.0.3", asset: "lightpanda-x86_64-linux" });
    expect(record.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await readdir(harness.dir)).filter((n) => n.endsWith(".part"))).toEqual([]);
  } finally {
    server.stop();
    await harness.done();
  }
});

test("a wrong digest, a missing digest or a foreign URL install nothing", async () => {
  const harness = await setup();
  const cases = [
    { opts: { digest: `sha256:${"0".repeat(64)}` }, code: "checksum", downloads: 1 },
    { opts: { digest: null }, code: "no-digest", downloads: 0 },
    { opts: { url: () => "https://example.com/lightpanda" }, code: "release", downloads: 0 },
  ] as const;
  try {
    harness.store.setPreference("lightpanda", "0");
    for (const { opts, code, downloads } of cases) {
      const server = releaseServer("lightpanda-x86_64-linux", standIn(), opts);
      try {
        const browser = new Lightpanda(harness.store, { ...harness.options, ...server.options });
        const status = await browser.install();
        expect(status).toMatchObject({ state: "error", enabled: false, error: { code } });
        expect(harness.store.preference("lightpanda")).toBe("0");
        expect(server.requests.filter((p) => p.startsWith("/download/"))).toHaveLength(downloads);
        expect(await Bun.file(join(harness.dir, "lightpanda")).exists()).toBe(false);
        expect((await readdir(harness.dir).catch(() => [])).filter((n) => n.endsWith(".part"))).toEqual([]);
      } finally {
        server.stop();
      }
    }
  } finally {
    await harness.done();
  }
});

test("a binary that does not run (e.g. musl, wrong CPU) is refused after the checksum", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", "#!/bin/sh\necho 'cannot execute' >&2\nexit 127\n");
  try {
    const status = await new Lightpanda(harness.store, { ...harness.options, ...server.options }).install();
    expect(status).toMatchObject({ state: "error", error: { code: "version", detail: "cannot execute" } });
    expect(await Bun.file(join(harness.dir, "lightpanda")).exists()).toBe(false);
  } finally {
    server.stop();
    await harness.done();
  }
});

test("cancelling a download in progress removes the partial file; installing again works", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", standIn() + "#".repeat(5000), { slow: true });
  try {
    const browser = new Lightpanda(harness.store, { ...harness.options, ...server.options });
    const pending = browser.install();
    await until(() => server.requests.some((p) => p.startsWith("/download/")));
    browser.cancelInstall();
    server.release();
    expect(await pending).toMatchObject({ state: "error", error: { code: "cancelled" } });
    expect((await readdir(harness.dir)).filter((n) => n.endsWith(".part"))).toEqual([]);
    expect(await Bun.file(join(harness.dir, "lightpanda")).exists()).toBe(false);
    expect((await browser.install()).state).toBe("ready");
  } finally {
    server.stop();
    await harness.done();
  }
});

test("shutdown cancels a stalled install, cleans up, and reads preferences through the current Store proxy", async () => {
  const harness = await setup();
  const previous = new Store(join(harness.directory, "previous.db"));
  const next = new Store(join(harness.directory, "next.db"));
  let current = previous;
  let previousClosed = false;
  const proxy: Pick<Store, "preference" | "setPreference"> = {
    preference: (key) => current.preference(key),
    setPreference: (key, value) => current.setPreference(key, value),
  };
  const server = releaseServer("lightpanda-x86_64-linux", standIn(), { slow: true });
  const browser = new Lightpanda(proxy, { ...harness.options, ...server.options });
  try {
    const pending = browser.install();
    await until(() => existsSync(harness.dir) && readdirSync(harness.dir).some((name) => name.endsWith(".part")));
    current = next;
    previous.close();
    previousClosed = true;
    expect((await browser.setEnabled(true)).enabled).toBe(true);
    expect(next.preference("lightpanda")).toBe("1");
    await browser.shutdown();
    expect(await pending).toMatchObject({ state: "error", enabled: true, error: { code: "cancelled" } });
    expect(await readdir(harness.dir)).toEqual([]);
    expect(await Bun.file(browser.managedPath).exists()).toBe(false);
    await browser.shutdown();
  } finally {
    await browser.shutdown();
    if (!previousClosed) previous.close();
    next.close();
    server.release();
    server.stop();
    await harness.done();
  }
});

test("shutdown waits for final status reads even after the download has finished", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", standIn());
  const browser = new Lightpanda(harness.store, { ...harness.options, ...server.options });
  const detect = browser.detect.bind(browser);
  let checking = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const probe = spyOn(browser, "detect").mockImplementation(async () => {
    checking = true;
    await gate;
    return detect();
  });
  let stopping: Promise<void> | undefined;
  try {
    const pending = browser.install();
    await until(() => checking);
    expect(await Bun.file(browser.managedPath).exists()).toBe(true);
    let stopped = false;
    stopping = browser.shutdown().then(() => { stopped = true; });
    await Bun.sleep(10);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(await pending).toMatchObject({ state: "ready", version: "1.0.3" });
    expect(stopped).toBe(true);
  } finally {
    release();
    await stopping;
    await browser.shutdown();
    probe.mockRestore();
    server.stop();
    await harness.done();
  }
});

test("prepare adds the browser to a session only when installed and on", async () => {
  const harness = await setup();
  try {
    const onPath = await executable(harness.directory, "lightpanda");
    const browser = new Lightpanda(harness.store, { ...harness.options, executable: onPath });
    const off = harness.session();
    await browser.prepare(off, "codex");
    expect(off.mcp).toBeUndefined();
    await browser.setEnabled(true);
    const missing = harness.session();
    await harness.browser.prepare(missing, "codex");
    expect(missing.mcp).toBeUndefined();
    const on = harness.session({ docs: { type: "http", url: "http://127.0.0.1:1/mcp" } });
    await browser.prepare(on, "codex");
    expect(on.mcp).toEqual({
      docs: { type: "http", url: "http://127.0.0.1:1/mcp" },
      lightpanda: { type: "stdio", command: onPath, args: ["mcp"], env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" } },
    });
    expect(on.instructions).toContain("`lightpanda`");
    expect(on.instructions).toContain("native search");
    expect(on.instructions).toContain("screenshots are text renderings");
  } finally {
    await harness.done();
  }
});

test("cached PATH versions are invalidated when the binary changes, disappears or loses execute permission", async () => {
  const harness = await setup();
  try {
    const path = await executable(harness.directory, "lightpanda");
    const browser = new Lightpanda(harness.store, { ...harness.options, executable: path });
    expect((await browser.status()).version).toBe("1.0.3");
    await writeFile(path, standIn("2.0.0"));
    expect((await browser.status()).version).toBe("2.0.0");
    await chmod(path, 0o600);
    expect((await browser.status()).state).toBe("absent");
    await chmod(path, 0o755);
    expect((await browser.status()).state).toBe("ready");
    await rm(path);
    expect((await browser.status()).state).toBe("absent");
    await browser.setEnabled(true);
    const options = harness.session();
    await browser.prepare(options, "codex");
    expect(options.mcp).toBeUndefined();
  } finally {
    await harness.done();
  }
});

test("cancelling during version verification kills the probe and never publishes the binary", async () => {
  const harness = await setup();
  const marker = join(harness.directory, "probe-pid");
  const body = `#!/bin/sh\necho $$ > '${marker}'\nwhile :; do :; done\n`;
  const server = releaseServer("lightpanda-x86_64-linux", body);
  let pending: Promise<unknown> | undefined;
  const browser = new Lightpanda(harness.store, { ...harness.options, ...server.options });
  try {
    pending = browser.install();
    await until(() => existsSync(marker));
    const pid = Number(await readFile(marker, "utf8"));
    browser.cancelInstall();
    expect(await pending).toMatchObject({
      state: "error",
      error: { code: "cancelled" },
    });
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await Bun.file(browser.managedPath).exists()).toBe(false);
    expect(await readdir(harness.dir)).toEqual([]);
  } finally {
    browser.cancelInstall();
    await pending;
    server.stop();
    await harness.done();
  }
});

test("version verification has a time and output bound", async () => {
  const harness = await setup({ versionTimeoutMs: 50 });
  try {
    for (const body of [
      "#!/bin/sh\nwhile :; do :; done\n",
      "#!/bin/sh\nwhile :; do echo abcdefghijklmnopqrstuvwxyz; done\n",
    ]) {
      const server = releaseServer("lightpanda-x86_64-linux", body);
      try {
        const browser = new Lightpanda(harness.store, {
          ...harness.options,
          ...server.options,
        });
        expect(await browser.install()).toMatchObject({
          state: "error",
          error: { code: "version" },
        });
        expect(await Bun.file(browser.managedPath).exists()).toBe(false);
        expect(await readdir(harness.dir)).toEqual([]);
      } finally {
        server.stop();
      }
    }
  } finally {
    await harness.done();
  }
});

test("a stalled download times out without waiting for another byte and can be retried", async () => {
  const harness = await setup({ installTimeoutMs: 100 });
  const server = releaseServer("lightpanda-x86_64-linux", standIn(), {
    slow: true,
  });
  const browser = new Lightpanda(harness.store, { ...harness.options, ...server.options });
  try {
    expect(await browser.install()).toMatchObject({
      state: "error",
      error: { code: "network", detail: "Installation timed out" },
    });
    expect(await readdir(harness.dir)).toEqual([]);
    expect((await browser.install()).state).toBe("ready");
  } finally {
    browser.cancelInstall();
    server.release();
    server.stop();
    await harness.done();
  }
});

test("asset metadata and received bytes are bounded before version execution", async () => {
  const harness = await setup();
  try {
    const body = standIn();
    for (const size of [
      0,
      body.length + 1,
      body.length - 1,
      512 * 1024 * 1024,
    ]) {
      const server = releaseServer("lightpanda-x86_64-linux", body, { size });
      try {
        const get: typeof fetch = (async (
          input: Parameters<typeof fetch>[0],
          init: Parameters<typeof fetch>[1],
        ) => {
          const response = await fetch(input, init);
          if (String(input).includes("/download/"))
            return new Response(response.body);
          return response;
        }) as typeof fetch;
        const browser = new Lightpanda(harness.store, {
          ...harness.options,
          ...server.options,
          fetch: get,
        });
        expect(await browser.install()).toMatchObject({
          state: "error",
          error: { code: size === body.length + 1 ? "network" : "release" },
        });
        expect(await Bun.file(browser.managedPath).exists()).toBe(false);
      } finally {
        server.stop();
      }
    }
    const server = releaseServer("lightpanda-x86_64-linux", body);
    try {
      const browser = new Lightpanda(harness.store, {
        ...harness.options,
        ...server.options,
        maxDownloadBytes: 8,
      });
      expect(await browser.install()).toMatchObject({
        state: "error",
        error: { code: "release" },
      });
      expect(server.requests).toEqual(["/releases/latest"]);
    } finally {
      server.stop();
    }
  } finally {
    await harness.done();
  }
});

test.skipIf(process.platform !== "linux")(
  "a full disk rejects a large write, removes the partial file and permits retry",
  async () => {
    const harness = await setup();
    const body = standIn() + `#${"x".repeat(1024 * 1024)}`;
    const server = releaseServer("lightpanda-x86_64-linux", body);
    const open = fs.open;
    const probe = spyOn(fs, "open").mockImplementation((path, flags, mode) =>
      String(path).endsWith(".part")
        ? open("/dev/full", "w")
        : open(path, flags, mode),
    );
    try {
      const browser = new Lightpanda(harness.store, {
        ...harness.options,
        ...server.options,
      });
      expect(await browser.install()).toMatchObject({
        state: "error",
        error: { code: "disk" },
      });
      expect((await browser.status()).error?.detail).toContain("ENOSPC");
      expect(await readdir(harness.dir)).toEqual([]);
      probe.mockRestore();
      expect((await browser.install()).state).toBe("ready");
    } finally {
      probe.mockRestore();
      server.stop();
      await harness.done();
    }
  },
);

test("a failed reinstall preserves the previous binary and reports the error", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", standIn("2.0.0"), {
    digest: `sha256:${"0".repeat(64)}`,
  });
  try {
    await mkdir(harness.dir, { recursive: true });
    await executable(harness.dir, "lightpanda", standIn("1.0.3"));
    const browser = new Lightpanda(harness.store, {
      ...harness.options,
      ...server.options,
    });
    expect(await browser.install()).toMatchObject({
      state: "ready",
      version: "1.0.3",
      error: { code: "checksum" },
    });
    expect(await readFile(browser.managedPath, "utf8")).toBe(standIn("1.0.3"));
    expect(await readdir(harness.dir)).toEqual(["lightpanda"]);
  } finally {
    server.stop();
    await harness.done();
  }
});

test("metadata disk errors before commit preserve the existing executable", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", standIn("2.0.0"));
  const write = fs.writeFile;
  const probe = spyOn(fs, "writeFile").mockImplementation(
    (path, data, options) => {
      if (String(path).endsWith(".part.json"))
        return Promise.reject(new Error("ENOSPC: no space left on device"));
      return write(path, data, options);
    },
  );
  try {
    await mkdir(harness.dir, { recursive: true });
    await executable(harness.dir, "lightpanda");
    const browser = new Lightpanda(harness.store, {
      ...harness.options,
      ...server.options,
    });
    expect(await browser.install()).toMatchObject({
      state: "ready",
      version: "1.0.3",
      error: { code: "disk" },
    });
    expect(await readFile(browser.managedPath, "utf8")).toBe(standIn());
    expect(await readdir(harness.dir)).toEqual(["lightpanda"]);
  } finally {
    probe.mockRestore();
    server.stop();
    await harness.done();
  }
});

test("cancellation after a successful version check and before commit keeps the old binary", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", standIn("2.0.0"));
  const browser = new Lightpanda(harness.store, { ...harness.options, ...server.options });
  const write = fs.writeFile;
  const probe = spyOn(fs, "writeFile").mockImplementation(async (path, data, options) => {
    await write(path, data, options);
    if (String(path).endsWith(".part.json")) browser.cancelInstall();
  });
  try {
    await mkdir(harness.dir, { recursive: true });
    await executable(harness.dir, "lightpanda");
    expect(await browser.install()).toMatchObject({ state: "ready", version: "1.0.3", error: { code: "cancelled" } });
    expect(await readFile(browser.managedPath, "utf8")).toBe(standIn());
    expect(await readdir(harness.dir)).toEqual(["lightpanda"]);
  } finally {
    probe.mockRestore();
    server.stop();
    await harness.done();
  }
});

test("an interrupted transfer preserves the old binary and cleans its partial file", async () => {
  const harness = await setup();
  const server = releaseServer("lightpanda-x86_64-linux", standIn());
  try {
    await mkdir(harness.dir, { recursive: true });
    await executable(harness.dir, "lightpanda");
    const get: typeof fetch = (async (
      input: Parameters<typeof fetch>[0],
      init: Parameters<typeof fetch>[1],
    ) => {
      if (!String(input).includes("/download/")) return fetch(input, init);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("#!/bin/sh\n"));
            controller.error(new Error("Connection reset"));
          },
        }),
      );
    }) as typeof fetch;
    const browser = new Lightpanda(harness.store, {
      ...harness.options,
      ...server.options,
      fetch: get,
    });
    expect(await browser.install()).toMatchObject({
      state: "ready",
      version: "1.0.3",
      error: { code: "network" },
    });
    expect(await readFile(browser.managedPath, "utf8")).toBe(standIn());
    expect(await readdir(harness.dir)).toEqual(["lightpanda"]);
  } finally {
    server.stop();
    await harness.done();
  }
});

test("existing browser configuration avoids probes; unrelated names do not suppress the browser", async () => {
  const harness = await setup();
  try {
    harness.store.setPreference("lightpanda", "1");
    const detect = spyOn(harness.browser, "detect");
    await harness.browser.prepare(
      harness.session({
        lightpanda: { type: "http", url: "http://127.0.0.1:1/mcp" },
      }),
      "codex",
    );
    expect(detect).not.toHaveBeenCalled();
    expect(
      hasLightpanda({ "lightpanda-docs": { command: "lightpanda-helper" } }),
    ).toBe(false);
    expect(
      hasLightpanda({ browser: { command: "/opt/lightpanda-x86_64-linux" } }),
    ).toBe(true);
    detect.mockImplementation(async () => {
      harness.store.setPreference("lightpanda", "0");
      return {
        executable: "/opt/lightpanda",
        version: "1.0.3",
        source: "path",
      };
    });
    const options = harness.session();
    await harness.browser.prepare(options, "codex");
    expect(options.mcp).toBeUndefined();
    expect(options.instructions).toBe("Base");
    detect.mockRestore();
  } finally {
    await harness.done();
  }
});

test("malformed and oversized release metadata are rejected without downloading", async () => {
  const harness = await setup();
  try {
    for (const body of [
      '{"assets":{}}',
      '{"assets":[],"padding":"' + "x".repeat(1024 * 1024) + '"}',
    ]) {
      let calls = 0;
      const get = (async () => {
        calls++;
        return new Response(body);
      }) as unknown as typeof fetch;
      const browser = new Lightpanda(harness.store, { ...harness.options, fetch: get });
      expect(await browser.install()).toMatchObject({
        state: "error",
        error: { code: "release" },
      });
      expect(calls).toBe(1);
    }
  } finally {
    await harness.done();
  }
});

test("Codex project configuration in an intermediate directory takes precedence", async () => {
  const harness = await setup();
  try {
    const area = join(harness.repo, "packages/web");
    const cwd = join(area, "src/components");
    await mkdir(join(area, ".codex"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    const content = '[mcp_servers.lightpanda]\ncommand = "/opt/my-lightpanda"\nargs = ["mcp"]\n';
    await writeFile(join(area, ".codex/config.toml"), content);
    harness.store.setPreference("lightpanda", "1");
    const options = { ...harness.session(), cwd };
    const probe = spyOn(harness.browser, "detect");
    await harness.browser.prepare(options, "codex");
    expect(options.mcp).toBeUndefined();
    expect(options.instructions).toBe("Base");
    expect(probe).not.toHaveBeenCalled();
    expect(await readFile(join(area, ".codex/config.toml"), "utf8")).toBe(content);
    probe.mockRestore();
  } finally {
    await harness.done();
  }
});

test("the person's own Lightpanda wins: session MCP files and each agent's configuration", async () => {
  const harness = await setup();
  try {
    const onPath = await executable(harness.directory, "lightpanda");
    const browser = new Lightpanda(harness.store, { ...harness.options, executable: onPath });
    await browser.setEnabled(true);
    const mine = { type: "stdio" as const, command: "/opt/lp/lightpanda", args: ["mcp", "--obey-robots"] };
    const explicit: Record<string, PortableMcp>[] = [{ lightpanda: mine }, { web: mine }];
    for (const mcp of explicit) {
      const options = harness.session(mcp);
      await browser.prepare(options, "claude");
      expect(options.mcp).toEqual(mcp);
      expect(options.instructions).toBe("Base");
    }
    const configs: [Parameters<Lightpanda["prepare"]>[1], string, string][] = [
      ["codex", ".codex/config.toml", `[mcp_servers.lightpanda]\ncommand = "lightpanda"\nargs = ["mcp"]\n`],
      ["claude", ".claude.json", JSON.stringify({ projects: { [harness.repo]: { mcpServers: { browser: { command: "/usr/bin/lightpanda", args: ["mcp"] } } } } })],
      ["cursor", ".cursor/mcp.json", JSON.stringify({ mcpServers: { lightpanda: { command: "lightpanda" } } })],
      ["antigravity", ".gemini/settings.json", JSON.stringify({ mcpServers: { Lightpanda: { command: "lp" } } })],
    ];
    for (const [engine, file, content] of configs) {
      const before = harness.session();
      await browser.prepare(before, engine);
      expect(before.mcp?.lightpanda).toBeDefined();
      await mkdir(join(harness.home, file, ".."), { recursive: true });
      await writeFile(join(harness.home, file), content);
      const after = harness.session();
      await browser.prepare(after, engine);
      expect(after.mcp).toBeUndefined();
      expect(await readFile(join(harness.home, file), "utf8")).toBe(content);
    }
    await writeFile(join(harness.repo, ".mcp.json"), JSON.stringify({ mcpServers: { lightpanda: { command: "lightpanda" } } }));
    expect(await browser.configured("claude", harness.session())).toBe(true);
    expect(hasLightpanda({ docs: { url: "http://x" } })).toBe(false);
  } finally {
    await harness.done();
  }
});

test("the coordinator gives the principal and its delegates the browser, each its own server", async () => {
  const harness = await setup();
  const adapters = fakeAdapters();
  const onPath = await executable(harness.directory, "lightpanda");
  const browser = new Lightpanda(harness.store, { ...harness.options, executable: onPath });
  const core = createCoordinator(
    harness.store, await loadWorkspace(harness.repo), adapters,
    undefined, undefined, undefined, undefined, [browser],
  );
  try {
    await core.switch("claude");
    expect(adapters.claude.sessions[0]!.options.mcp?.lightpanda).toBeUndefined();
    await browser.setEnabled(true);
    await core.switch("codex");
    expect(adapters.codex.sessions[0]!.options.mcp?.lightpanda).toMatchObject({ command: onPath, args: ["mcp"] });
    const task = await core.spawn(core.main.id, { engine: "antigravity", prompt: "Read the page" });
    await until(() => adapters.antigravity.sessions.length > 0);
    const delegate = adapters.antigravity.sessions[0]!.options.mcp!;
    expect(delegate.lightpanda).toMatchObject({ command: onPath, args: ["mcp"] });
    expect(delegate).not.toBe(adapters.codex.sessions[0]!.options.mcp);
    await until(() => core.tasks.find((item) => item.id === task.id)?.state === "completed");
  } finally {
    await core.shutdown();
    await harness.done();
  }
});

const real = process.env.LIGHTPANDA_BIN;
test.skipIf(!real)("real lightpanda mcp: tools, isolation, close and cancel", async () => {
  let cookie = 0;
  const page = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/hang") return new Promise<Response>(() => {});
      const set: Record<string, string> = path === "/login" ? { "set-cookie": `sid=s${++cookie}; Path=/` } : {};
      return new Response(`<html><head><title>CB ${path}</title></head><body><h1>Olá ${path}</h1><a href="/next">next</a></body></html>`, {
        headers: { "content-type": "text/html", ...set },
      });
    },
  });
  const base = `http://127.0.0.1:${page.port}`;
  const start = () => {
    const child = Bun.spawn([real!, "mcp"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: "true" },
    });
    const waiters = new Map<number, (reply: any) => void>();
    void (async () => {
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        buffer += decoder.decode(chunk);
        let at;
        while ((at = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, at).trim();
          buffer = buffer.slice(at + 1);
          if (line) {
            const message = JSON.parse(line);
            waiters.get(message.id)?.(message);
          }
        }
      }
    })();
    let id = 0;
    const send = (method: string, params: object = {}) =>
      new Promise<any>((resolve) => {
        waiters.set(++id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    const tool = async (name: string, args: object = {}) => (await send("tools/call", { name, arguments: args })).result;
    return { child, send, tool };
  };
  const firstClient = start();
  const secondClient = start();
  try {
    for (const thirdClient of [firstClient, secondClient]) {
      const init = await thirdClient.send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codebun-test", version: "0" } });
      expect(init.result.serverInfo.name).toBe("lightpanda");
      thirdClient.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    }
    const names = (await firstClient.send("tools/list")).result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["goto", "markdown", "links", "click", "getCookies"]));
    const goto = await firstClient.tool("goto", { url: `${base}/login` });
    expect(goto.structuredContent).toMatchObject({ httpStatus: 200, title: "CB /login" });
    expect((await firstClient.tool("markdown")).content[0].text).toContain("Olá /login");
    await secondClient.tool("goto", { url: `${base}/home` });
    expect(JSON.stringify(await firstClient.tool("getCookies", { url: base }))).toContain("sid");
    expect(JSON.stringify(await secondClient.tool("getCookies", { url: base }))).not.toContain("sid");
    firstClient.child.stdin.end();
    expect(await Promise.race([firstClient.child.exited, Bun.sleep(5000).then(() => "timeout")])).toBe(0);
    const started = Date.now();
    void secondClient.tool("goto", { url: `${base}/hang`, timeout: 2000 });
    await Bun.sleep(300);
    secondClient.child.kill("SIGTERM");
    expect(await Promise.race([secondClient.child.exited.then(() => "exited"), Bun.sleep(1000).then(() => "running")])).toBe("running");
    secondClient.child.stdin.end();
    expect(await Promise.race([secondClient.child.exited.then(() => "exited"), Bun.sleep(6000).then(() => "running")])).toBe("exited");
    expect(Date.now() - started).toBeGreaterThan(1800);
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const transport = new StdioClientTransport({ command: real!, args: ["mcp"], env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: "true" } as Record<string, string>, stderr: "ignore" });
    const client = new Client({ name: "codebun-test", version: "0" });
    await client.connect(transport);
    const pid = transport.pid!;
    void client.callTool({ name: "goto", arguments: { url: `${base}/hang`, timeout: 60000 } }).catch(() => {});
    await Bun.sleep(300);
    await client.close();
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await until(() => !alive(), 6000);
  } finally {
    firstClient.child.kill("SIGKILL");
    secondClient.child.kill("SIGKILL");
    page.stop(true);
  }
}, 30000);

test("official releases come from the project's own GitHub repository", () => {
  expect(githubRelease("lightpanda-io/browser")).toEqual({
    latest: "https://api.github.com/repos/lightpanda-io/browser/releases/latest",
    downloads: "https://github.com/lightpanda-io/browser/releases/download/",
  });
});
