import type {
  CodegraphErrorCode,
  CodegraphProjectStatus,
  CodegraphStatus,
  Failure,
} from "../../domain/managed-tools";
import { homedir } from "node:os";
import { t } from "../../i18n/core";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { Database } from "bun:sqlite";
import { stateDirectory, type Store } from "../storage/store";
import type { EngineId, PortableMcp, SessionOptions } from "../../domain/types";
import type { ManagedTool } from "../../ports/managed-tool";
import { githubRelease } from "../updates/github-release";
import { executableFingerprint } from "../engines/executable-fingerprint";
import { rethrowAsDiskError } from "../process/disk-error";
import { isProcessAlive } from "../process/process-liveness";
import { extractBundle } from "./archive";
import { hasUserCodegraph } from "./config";
import {
  codegraphEnvironment,
  runCodegraph,
  serveLimits,
  versionOf,
} from "./process";
export { hasCodegraph } from "./config";

export interface CodegraphOptions {
  dir?: string;
  executable?: string | null;
  home?: string;
  fetch?: typeof fetch;
  releaseUrl?: string;
  downloadPrefix?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  installTimeoutMs?: number;
  versionTimeoutMs?: number;
  initializeTimeoutMs?: number;
  maxDownloadBytes?: number;
  maxExtractedBytes?: number;
  maxArchiveEntries?: number;
}
const officialRelease = githubRelease("colbymchenry/codegraph");
const progressStepBytes = 1 << 20;
const sqliteHeaderBytes = 100;
const suppressGitHookOfferDuringInit = {
  CODEGRAPH_NO_WATCH: "0",
  CODEGRAPH_FORCE_WATCH: "1",
};
const serverName = "codegraph";

export function assetName(platform: string, arch: string) {
  return ["linux", "darwin"].includes(platform) &&
    ["x64", "arm64"].includes(arch)
    ? `codegraph-${platform}-${arch}.tar.gz`
    : undefined;
}

interface PublishedRelease {
  version: string;
  tag: string;
  asset: string;
  url: string;
  sha256: string;
  size: number;
  maxBytes: number;
}

class CodegraphError extends Error {
  constructor(
    readonly code: CodegraphErrorCode,
    message = code as string,
  ) {
    super(message);
  }
}
const toFailure = (error: unknown, fallback: CodegraphErrorCode): Failure => ({
  code: error instanceof CodegraphError ? error.code : fallback,
  detail:
    error instanceof Error
      ? error.message.slice(0, 300)
      : String(error).slice(0, 300),
});
const withDiskErrorCode = <T>(operation: Promise<T>) =>
  rethrowAsDiskError(operation, (message) => new CodegraphError("disk", message));

async function boundedText(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
) {
  const stream = Readable.fromWeb(body as any, { signal });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 1024 * 1024)
        throw new CodegraphError("release", "Release metadata exceeds 1 MiB");
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    stream.destroy();
  }
}

async function rootDirectory(root: string, home: string) {
  if (!root || !isAbsolute(root) || root.includes("\0"))
    throw new CodegraphError(
      "root",
      "An absolute project directory is required",
    );
  const path = await realpath(root).catch(() => undefined);
  const homePath = await realpath(home).catch(() => resolve(home));
  if (
    !path ||
    path === dirname(path) ||
    path === homePath ||
    !(await stat(path)).isDirectory()
  )
    throw new CodegraphError("root", "Select a project directory");
  const indexStat = await lstat(join(path, ".codegraph")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (indexStat && (!indexStat.isDirectory() || indexStat.isSymbolicLink()))
    throw new CodegraphError("root", "The index directory must not be a link");
  const db = await lstat(join(path, ".codegraph/codegraph.db")).catch(
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (db && (!db.isFile() || db.isSymbolicLink()))
    throw new CodegraphError(
      "root",
      "The index database must be a regular file",
    );
  return path;
}

const foreignIndexMessage =
  "The existing .codegraph/codegraph.db is not a SQLite database. Preserve it elsewhere before retrying; it was not modified.";

async function projectIndex(root: string) {
  const path = join(root, ".codegraph/codegraph.db");
  const file = await lstat(path).catch(() => undefined);
  const exists = file?.isFile() ?? false;
  const incomplete = {
    exists,
    complete: false,
    schemaAbsent: !exists || file?.size === 0,
    foreign: false,
  };
  if (!file?.isFile() || file.size === 0) return incomplete;
  if (file.size < sqliteHeaderBytes) return { ...incomplete, foreign: true };
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    if (
      !db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes'",
        )
        .get()
    )
      return { ...incomplete, schemaAbsent: true };
    const state = db
      .query("SELECT value FROM project_metadata WHERE key='index_state'")
      .get() as { value?: string } | null;
    return { ...incomplete, complete: state?.value === "complete" };
  } catch (error) {
    return (error as { code?: string }).code === "SQLITE_NOTADB"
      ? { ...incomplete, foreign: true }
      : incomplete;
  } finally {
    db?.close();
  }
}

function initializationDetail(result: {
  code: number;
  stdout: string;
  stderr: string;
}) {
  const reason =
    result.code !== 0
      ? `CodeGraph initialization failed (exit ${result.code})`
      : "CodeGraph exited without a complete index";
  const output = (["stderr", "stdout"] as const).flatMap((name) => {
    const printed = stripVTControlCharacters(result[name])
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return printed ? [{ name, printed }] : [];
  });
  if (!output.length) return reason;
  const overhead =
    output.reduce((size, { name }) => size + name.length + 2, 0) +
    (output.length - 1) * 2;
  const limit = Math.floor(
    (300 - reason.length - 2 - overhead) / output.length,
  );
  return `${reason}: ${output.map(({ name, printed }) => `${name}: ${printed.slice(-limit)}`).join("; ")}`;
}

async function isHeldBySession(bundle: string) {
  const bundleStat = await withDiskErrorCode(lstat(bundle));
  if (!bundleStat.isDirectory() || bundleStat.isSymbolicLink()) return false;
  const markers = await withDiskErrorCode(readdir(bundle));
  return markers.some((marker) => {
    const pid = Number(/^\.codebun-session-(\d+)$/.exec(marker)?.[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
    return isProcessAlive(pid);
  });
}

async function removeUnheldBundles(versionsDirectory: string) {
  const removeAll = () =>
    withDiskErrorCode(rm(versionsDirectory, { force: true, recursive: true }));
  const directory = await lstat(versionsDirectory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!directory?.isDirectory() || directory.isSymbolicLink())
    return removeAll();
  for (const name of await withDiskErrorCode(readdir(versionsDirectory))) {
    const bundle = join(versionsDirectory, name);
    if (!(await isHeldBySession(bundle)))
      await withDiskErrorCode(rm(bundle, { force: true, recursive: true }));
  }
  if (!(await withDiskErrorCode(readdir(versionsDirectory))).length)
    await removeAll();
}

export class Codegraph implements ManagedTool<CodegraphStatus> {
  static readonly id = "codegraph";
  readonly id = Codegraph.id;
  private installing?: AbortController;
  private completion?: Promise<CodegraphStatus>;
  private removal?: Promise<CodegraphStatus>;
  private progress?: CodegraphStatus["progress"];
  private installFailure?: Failure;
  private listeners = new Set<(status: CodegraphStatus) => void>();
  private notifications = new Set<Promise<void>>();
  private stopping = false;
  private versions = new Map<string, { identity: string; version: string }>();
  private indexing = new Map<
    string,
    {
      abort: AbortController;
      promise: Promise<CodegraphStatus>;
      active: boolean;
    }
  >();
  private projectFailures = new Map<string, Failure>();

  constructor(
    private store: Pick<Store, "preference" | "setPreference">,
    private options: CodegraphOptions = {},
  ) {}

  get dir() {
    return this.options.dir || join(stateDirectory(), "codegraph");
  }
  get managedPath() {
    return join(this.dir, "current/bin/codegraph");
  }
  get enabled() {
    return this.store.preference("codegraph") === "1";
  }
  private get asset() {
    return assetName(
      this.options.platform || process.platform,
      this.options.arch || process.arch,
    );
  }
  private get home() {
    return this.options.home || homedir();
  }
  private get processEnvironment(): Record<string, string> {
    return this.options.home
      ? {
          HOME: this.home,
          USERPROFILE: this.home,
          XDG_CONFIG_HOME: join(this.home, ".config"),
          XDG_CACHE_HOME: join(this.home, ".cache"),
          XDG_STATE_HOME: join(this.home, ".local/state"),
        }
      : {};
  }

  onChange(listener: (status: CodegraphStatus) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed(): Promise<void> {
    if (this.stopping || !this.listeners.size) return Promise.resolve();
    const work = (async () => {
      const status = await this.status();
      for (const listener of this.listeners)
        try {
          listener(status);
        } catch {}
    })();
    const completion = work.finally(() => {
      this.notifications.delete(completion);
    });
    this.notifications.add(completion);
    return completion;
  }

  async detect(signal?: AbortSignal) {
    const onPath =
      this.options.executable === undefined
        ? Bun.which("codegraph")
        : this.options.executable;
    const candidates: [string, "managed" | "path"][] = [
      [this.managedPath, "managed"],
    ];
    if (onPath) candidates.push([resolve(onPath), "path"]);
    for (const [path, source] of candidates) {
      signal?.throwIfAborted();
      const executable = await realpath(path).catch(() => undefined);
      if (!executable) continue;
      const identity = await executableFingerprint(executable);
      if (!identity) {
        this.versions.delete(executable);
        continue;
      }
      let version =
        this.versions.get(executable)?.identity === identity
          ? this.versions.get(executable)!.version
          : undefined;
      if (!version) {
        try {
          version = await versionOf(
            executable,
            this.home,
            this.options.versionTimeoutMs,
            signal,
            this.processEnvironment,
          );
        } catch {
          continue;
        }
        if (identity !== (await executableFingerprint(executable))) continue;
        this.versions.set(executable, { identity, version });
      }
      return { executable, source, version };
    }
  }

  async status(root?: string): Promise<CodegraphStatus> {
    const status = await this.installationStatus();
    if (root !== undefined) status.project = await this.projectStatus(root);
    return status;
  }

  private installingStatus(): CodegraphStatus {
    return {
      state: "installing",
      enabled: this.enabled,
      progress: this.progress,
    };
  }

  private async installationStatus(): Promise<CodegraphStatus> {
    if (this.installing) return this.installingStatus();
    const found = await this.detect();
    if (this.installing) return this.installingStatus();
    const enabled = this.enabled;
    if (found)
      return {
        state: "ready",
        enabled,
        source: found.source,
        path: found.executable,
        version: found.version,
        ...(this.installFailure ? { error: this.installFailure } : {}),
      };
    if (!this.asset)
      return { state: "unsupported", enabled, error: { code: "unsupported" } };
    return this.installFailure
      ? { state: "error", enabled, error: this.installFailure }
      : { state: "absent", enabled };
  }

  private async projectStatus(root: string): Promise<CodegraphProjectStatus> {
    const key = resolve(root);
    try {
      const path = await rootDirectory(root, this.home);
      const index = await projectIndex(path);
      const error: Failure | undefined = index.foreign
        ? { code: "root", detail: foreignIndexMessage }
        : this.projectFailures.get(key);
      return {
        root: key,
        state: this.indexing.get(key)?.active
          ? "indexing"
          : index.complete
            ? "ready"
            : error
              ? "error"
              : "absent",
        ...(index.exists && !index.complete && !index.foreign
          ? { rebuild: true }
          : {}),
        ...(error ? { error } : {}),
      };
    } catch (error) {
      return { root: key, state: "error", error: toFailure(error, "root") };
    }
  }

  async setEnabled(enabled: boolean) {
    this.store.setPreference("codegraph", enabled ? "1" : "0");
    return this.status();
  }
  uninstall(): Promise<CodegraphStatus> {
    if (this.removal) return this.removal;
    return (this.removal = this.remove().finally(() => {
      this.removal = undefined;
    }));
  }

  private async remove() {
    if (this.completion)
      throw new Error(
        t("extensions.cancelBeforeUninstall", { name: "CodeGraph" }),
      );
    if ((await this.detect())?.source === "path")
      throw new Error(t("extensions.pathOwned", { name: "CodeGraph" }));
    if (this.completion)
      throw new Error(
        t("extensions.cancelBeforeUninstall", { name: "CodeGraph" }),
      );
    this.store.setPreference("codegraph", "0");
    await withDiskErrorCode(
      rm(join(this.dir, "current"), { force: true, recursive: true }),
    );
    await removeUnheldBundles(resolve(this.dir, "versions"));
    this.versions.clear();
    this.installFailure = undefined;
    await this.changed();
    return this.status();
  }
  cancelInstall() {
    this.installing?.abort();
  }
  cancelInstallAndReadStatus() {
    this.cancelInstall();
    return this.status();
  }
  cancelInitialize(root: string) {
    this.indexing.get(resolve(root))?.abort.abort();
  }
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.cancelInstall();
    for (const indexing of this.indexing.values()) indexing.abort.abort();
    await Promise.all([
      this.completion,
      this.removal,
      ...Array.from(this.indexing.values(), (indexing) => indexing.promise),
    ]);
    await Promise.all(this.notifications);
    this.listeners.clear();
  }

  install(): Promise<CodegraphStatus> {
    if (this.removal)
      return Promise.reject(
        new Error(t("extensions.uninstalling", { name: "CodeGraph" })),
      );
    if (this.completion) return this.completion;
    const abort = new AbortController();
    const deadline = AbortSignal.timeout(
      this.options.installTimeoutMs ?? 300_000,
    );
    const signal = AbortSignal.any([abort.signal, deadline]);
    this.installing = abort;
    this.progress = { received: 0 };
    this.completion = this.download(signal)
      .then(
        () => {
          this.installFailure = undefined;
        },
        (error) => {
          this.installFailure = abort.signal.aborted
            ? { code: "cancelled" }
            : deadline.aborted
              ? { code: "network", detail: "Installation timed out" }
              : toFailure(error, "network");
        },
      )
      .finally(() => {
        this.installing = undefined;
        this.progress = undefined;
      })
      .then(async () => {
        const result = await this.status();
        await this.changed();
        return result;
      })
      .finally(() => {
        this.completion = undefined;
      });
    void this.changed();
    return this.completion;
  }

  private async download(signal: AbortSignal) {
    const asset = this.asset;
    if (!asset) throw new CodegraphError("unsupported");
    const published = await this.publishedRelease(asset, signal);
    signal.throwIfAborted();
    await withDiskErrorCode(mkdir(this.dir, { recursive: true }));
    const stage = await withDiskErrorCode(mkdtemp(join(this.dir, ".install-")));
    try {
      const archive = join(stage, "bundle.tar.gz");
      await this.downloadVerified(published, archive, signal);
      const bundle = join(stage, "bundle");
      await this.unpack(published, archive, bundle, signal);
      await this.assertBundleVersion(published, bundle, stage, signal);
      await this.activate(published, bundle, stage, signal);
    } finally {
      await withDiskErrorCode(rm(stage, { force: true, recursive: true }));
    }
  }

  private async latestRelease(signal: AbortSignal): Promise<any> {
    const get = this.options.fetch || fetch;
    const response = await get(
      this.options.releaseUrl || officialRelease.latest,
      { signal, headers: { accept: "application/vnd.github+json" } },
    );
    if (!response.ok || !response.body)
      throw new CodegraphError("release", `HTTP ${response.status}`);
    try {
      return JSON.parse(await boundedText(response.body, signal));
    } catch (error) {
      signal.throwIfAborted();
      throw new CodegraphError(
        "release",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async publishedRelease(
    asset: string,
    signal: AbortSignal,
  ): Promise<PublishedRelease> {
    const release = await this.latestRelease(signal);
    const version = /^v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/.exec(
      release?.tag_name || "",
    )?.[1];
    if (!version || release.draft || release.prerelease)
      throw new CodegraphError("release", "Invalid stable release version");
    const releaseAsset = Array.isArray(release.assets)
      ? release.assets.find((candidate: any) => candidate?.name === asset)
      : undefined;
    const url = releaseAsset?.browser_download_url;
    const prefix = this.options.downloadPrefix || officialRelease.downloads;
    if (
      typeof url !== "string" ||
      url !== `${prefix}${release.tag_name}/${asset}`
    )
      throw new CodegraphError("release", "Unexpected release asset URL");
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(
      releaseAsset.digest || "",
    )?.[1];
    if (!sha256) throw new CodegraphError("no-digest");
    const maxBytes = this.options.maxDownloadBytes ?? 256 * 1024 * 1024;
    const { size } = releaseAsset;
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes)
      throw new CodegraphError("release", "Invalid release asset size");
    return {
      version,
      tag: release.tag_name,
      asset,
      url,
      sha256,
      size,
      maxBytes,
    };
  }

  private async downloadVerified(
    published: PublishedRelease,
    archive: string,
    signal: AbortSignal,
  ) {
    const get = this.options.fetch || fetch;
    const download = await get(published.url, { signal });
    if (!download.ok || !download.body)
      throw new CodegraphError("network", `HTTP ${download.status}`);
    const length = download.headers.get("content-length");
    if (length !== null && Number(length) !== published.size) {
      await download.body.cancel();
      throw new CodegraphError(
        "release",
        "Content-Length does not match release size",
      );
    }
    const file = await withDiskErrorCode(open(archive, "wx", 0o600)).catch(
      async (error) => {
        await download.body!.cancel();
        throw error;
      },
    );
    const hash = createHash("sha256");
    const stream = Readable.fromWeb(download.body as any, { signal });
    let received = 0;
    let notified = 0;
    try {
      for await (const chunk of stream) {
        signal.throwIfAborted();
        received += chunk.length;
        if (received > published.size || received > published.maxBytes)
          throw new CodegraphError(
            "release",
            "Download exceeds its size limit",
          );
        hash.update(chunk);
        await withDiskErrorCode(file.writeFile(chunk));
        this.progress = { received, total: published.size };
        if (received - notified > progressStepBytes) {
          notified = received;
          void this.changed();
        }
      }
    } finally {
      stream.destroy();
      await withDiskErrorCode(file.close());
    }
    signal.throwIfAborted();
    if (received !== published.size)
      throw new CodegraphError("network", "Incomplete release asset");
    if (hash.digest("hex") !== published.sha256)
      throw new CodegraphError("checksum");
  }

  private async unpack(
    published: PublishedRelease,
    archive: string,
    bundle: string,
    signal: AbortSignal,
  ) {
    try {
      await extractBundle(
        archive,
        bundle,
        published.asset.replace(/\.tar\.gz$/, ""),
        signal,
        this.options.maxExtractedBytes,
        this.options.maxArchiveEntries,
      );
    } catch (error) {
      signal.throwIfAborted();
      throw new CodegraphError(
        "archive",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async assertBundleVersion(
    published: PublishedRelease,
    bundle: string,
    stage: string,
    signal: AbortSignal,
  ) {
    let reported: string;
    try {
      reported = await versionOf(
        join(bundle, "bin/codegraph"),
        stage,
        this.options.versionTimeoutMs,
        signal,
        this.processEnvironment,
      );
    } catch (error) {
      signal.throwIfAborted();
      throw new CodegraphError(
        "version",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (reported !== published.version)
      throw new CodegraphError(
        "version",
        "Binary version does not match its release",
      );
  }

  private async activate(
    published: PublishedRelease,
    bundle: string,
    stage: string,
    signal: AbortSignal,
  ) {
    const { version, tag, asset, url, sha256 } = published;
    const record = {
      version,
      tag,
      asset,
      url,
      sha256,
      installedAt: new Date().toISOString(),
    };
    await withDiskErrorCode(
      writeFile(join(bundle, "install.json"), JSON.stringify(record, null, 2), {
        mode: 0o600,
        flag: "wx",
      }),
    );
    await withDiskErrorCode(
      mkdir(join(this.dir, "versions"), { recursive: true }),
    );
    const name = `${version}-${crypto.randomUUID()}`;
    const retained = join(this.dir, "versions", name);
    await withDiskErrorCode(rename(bundle, retained));
    let isCommitted = false;
    try {
      await withDiskErrorCode(
        symlink(join("versions", name), join(stage, "current")),
      );
      signal.throwIfAborted();
      await withDiskErrorCode(
        rename(join(stage, "current"), join(this.dir, "current")),
      );
      isCommitted = true;
    } finally {
      if (!isCommitted)
        await withDiskErrorCode(rm(retained, { force: true, recursive: true }));
    }
  }

  initialize(root: string): Promise<CodegraphStatus> {
    const key = resolve(root);
    const pending = this.indexing.get(key);
    if (pending) return pending.promise;
    const abort = new AbortController();
    const deadline = AbortSignal.timeout(
      this.options.initializeTimeoutMs ?? 600_000,
    );
    const signal = AbortSignal.any([abort.signal, deadline]);
    const operation = this.initializeProject(root, signal);
    const promise = operation
      .then(
        () => {
          this.projectFailures.delete(key);
        },
        (error) => {
          this.projectFailures.set(
            key,
            abort.signal.aborted
              ? { code: "cancelled" }
              : deadline.aborted
                ? { code: "index", detail: "Indexing timed out" }
                : toFailure(error, "index"),
          );
        },
      )
      .finally(() => {
        const indexing = this.indexing.get(key);
        if (indexing) indexing.active = false;
      })
      .then(() => this.status(root))
      .finally(() => {
        this.indexing.delete(key);
      });
    this.indexing.set(key, { abort, promise, active: true });
    return promise;
  }

  private async initializeProject(root: string, signal: AbortSignal) {
    const path = await rootDirectory(root, this.home);
    const found = await this.detect(signal);
    signal.throwIfAborted();
    if (!found) throw new CodegraphError("not-installed");
    this.retainBundle(found.executable);
    const index = await projectIndex(path);
    if (index.foreign) throw new CodegraphError("root", foreignIndexMessage);
    const command = index.complete
      ? ["sync", path, "--quiet"]
      : index.schemaAbsent
        ? ["init", path, "--yes"]
        : ["index", path, "--quiet"];
    const result = await runCodegraph([found.executable, ...command], {
      cwd: path,
      signal,
      env: { ...this.processEnvironment, ...suppressGitHookOfferDuringInit },
    });
    if (result.code !== 0 || !(await projectIndex(path)).complete)
      throw new CodegraphError("index", initializationDetail(result));
  }

  configured(
    engine: EngineId,
    options: Pick<SessionOptions, "cwd" | "originCwd" | "mcp">,
  ) {
    return hasUserCodegraph(engine, options, this.options.home);
  }

  async prepare(options: SessionOptions, engine: EngineId): Promise<void> {
    try {
      if (!this.enabled || (await this.configured(engine, options))) return;
      const root = await rootDirectory(options.cwd, this.home);
      if (!(await projectIndex(root)).complete) return;
      const found = await this.detect();
      if (!found || !this.enabled || this.indexing.has(resolve(options.cwd)))
        return;
      options.mcp = {
        ...options.mcp,
        [serverName]: this.server(found.executable, options.cwd),
      };
      options.instructions +=
        "\n\nCodeGraph is available as the MCP server `codegraph` for the indexed project at " +
        JSON.stringify(options.cwd) +
        ". Use it to inspect symbols, references and dependencies in this project. Keep queries within the session's authorized workspace.";
    } catch {}
  }

  private retainBundle(executable: string) {
    const bundle = dirname(dirname(executable));
    if (dirname(bundle) !== resolve(this.dir, "versions")) return;
    try {
      writeFileSync(join(bundle, `.codebun-session-${process.pid}`), "", {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  server(executable: string, root: string): PortableMcp {
    this.retainBundle(executable);
    return {
      type: "stdio",
      command: executable,
      args: ["serve", "--mcp", "--path", root],
      env: { ...codegraphEnvironment, ...serveLimits },
    };
  }
}
