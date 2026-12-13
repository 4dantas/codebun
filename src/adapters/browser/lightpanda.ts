import type { BrowserErrorCode, BrowserStatus } from "../../domain/managed-tools";
import { rethrowAsDiskError } from "../process/disk-error";
import { t } from "../../i18n/core";
import { join } from "node:path";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { stateDirectory, type Store } from "../storage/store";
import type { EngineId, PortableMcp, SessionOptions } from "../../domain/types";
import type { ManagedTool } from "../../ports/managed-tool";
import { githubRelease } from "../updates/github-release";
import {
  downloadVerifiedReleaseAsset,
  fetchLatestRelease,
  findVerifiedReleaseAsset,
  type VerifiedReleaseAsset,
} from "../updates/verified-release-asset";
import { run } from "../process/process";
import { executableFingerprint } from "../engines/executable-fingerprint";
import { hasUserLightpanda } from "./lightpanda-detection";
export { hasLightpanda } from "./lightpanda-detection";


export interface LightpandaOptions {
  dir?: string;
  executable?: string | null;
  home?: string;
  fetch?: typeof fetch;
  releaseUrl?: string;
  downloadPrefix?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  installTimeoutMs?: number;
  maxDownloadBytes?: number;
  versionTimeoutMs?: number;
}

const officialRelease = githubRelease("lightpanda-io/browser");
const serverName = "lightpanda";

export function assetName(platform: string, arch: string) {
  const os =
    platform === "linux"
      ? "linux"
      : platform === "darwin"
        ? "macos"
        : undefined;
  const cpu =
    arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  return os && cpu ? `lightpanda-${cpu}-${os}` : undefined;
}

interface PublishedAsset extends VerifiedReleaseAsset {
  name: string;
  tag?: string;
}

class InstallError extends Error {
  constructor(
    readonly code: BrowserErrorCode,
    detail?: string,
  ) {
    super(detail || code);
  }
}

const createInstallError = (code: BrowserErrorCode, detail?: string) =>
  new InstallError(code, detail);

async function versionOf(
  executable: string,
  signal?: AbortSignal,
  timeout = 10_000,
) {
  try {
    const deadline = AbortSignal.timeout(timeout);
    const abortSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const result = await run([executable, "version"], {
      env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" },
      signal: abortSignal,
      timeoutMs: Infinity,
      maxOutput: 4096,
    });
    if (result.truncated) throw new Error("Output size limit exceeded");
    const stdout = result.stdout.toString();
    const { stderr, code } = result;
    const version = /^\s*v?(\d+\.\d+\.\d+\S*)\s*$/.exec(stdout)?.[1];
    return code === 0 && version
      ? { version }
      : { failure: (stderr || stdout).trim().slice(0, 300) };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
}

const withDiskErrorCode = <T>(operation: Promise<T>) =>
  rethrowAsDiskError(operation, (message) => new InstallError("disk", message));

export class Lightpanda implements ManagedTool<BrowserStatus> {
  static readonly id = "lightpanda";
  readonly id = Lightpanda.id;
  private installing?: {
    abort: AbortController;
  };
  private completion?: Promise<BrowserStatus>;
  private removal?: Promise<BrowserStatus>;
  private progress?: BrowserStatus["progress"];
  private failure?: BrowserStatus["error"];
  private listeners = new Set<(status: BrowserStatus) => void>();
  private versions = new Map<
    string,
    { fingerprint: string; version: string }
  >();

  constructor(
    private store: Pick<Store, "preference" | "setPreference">,
    private options: LightpandaOptions = {},
  ) {}

  get dir() {
    return this.options.dir || join(stateDirectory(), "lightpanda");
  }
  get managedPath() {
    return join(this.dir, "lightpanda");
  }
  get enabled() {
    return this.store.preference("lightpanda") === "1";
  }
  private get asset() {
    return assetName(
      this.options.platform || process.platform,
      this.options.arch || process.arch,
    );
  }

  onChange(listener: (status: BrowserStatus) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  private async changed() {
    if (!this.listeners.size) return;
    const status = await this.status();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {}
    }
  }

  async detect(): Promise<
    | { executable: string; version: string; source: "managed" | "path" }
    | undefined
  > {
    const candidates: [string, "managed" | "path"][] = [];
    if (await Bun.file(this.managedPath).exists())
      candidates.push([this.managedPath, "managed"]);
    const onPath =
      this.options.executable === undefined
        ? Bun.which("lightpanda")
        : this.options.executable;
    if (onPath) candidates.push([onPath, "path"]);
    for (const [executable, source] of candidates) {
      const identity = await executableFingerprint(executable);
      if (!identity) {
        this.versions.delete(executable);
        continue;
      }
      const cached = this.versions.get(executable);
      let version =
        cached?.fingerprint === identity ? cached.version : undefined;
      if (!version) {
        const result = await versionOf(
          executable,
          undefined,
          this.options.versionTimeoutMs,
        );
        if (!result.version) continue;
        if (identity !== (await executableFingerprint(executable))) continue;
        version = result.version;
        this.versions.set(executable, { fingerprint: identity, version });
      }
      return { executable, version, source };
    }
    return undefined;
  }

  async status(): Promise<BrowserStatus> {
    if (this.installing)
      return {
        state: "installing",
        enabled: this.enabled,
        progress: this.progress,
      };
    const found = await this.detect();
    const enabled = this.enabled;
    if (this.installing)
      return { state: "installing", enabled, progress: this.progress };
    if (found)
      return {
        state: "ready",
        enabled,
        source: found.source,
        version: found.version,
        path: found.executable,
        ...(this.failure ? { error: this.failure } : {}),
      };
    if (!this.asset)
      return { state: "unsupported", enabled, error: { code: "unsupported" } };
    return this.failure
      ? { state: "error", enabled, error: this.failure }
      : { state: "absent", enabled };
  }

  async setEnabled(enabled: boolean) {
    this.store.setPreference("lightpanda", enabled ? "1" : "0");
    return this.status();
  }

  uninstall(): Promise<BrowserStatus> {
    if (this.removal) return this.removal;
    return (this.removal = this.remove().finally(() => {
      this.removal = undefined;
    }));
  }

  private async remove() {
    if (this.completion)
      throw new Error(
        t("extensions.cancelBeforeUninstall", { name: "Lightpanda" }),
      );
    if ((await this.detect())?.source === "path")
      throw new Error(t("extensions.pathOwned", { name: "Lightpanda" }));
    if (this.completion)
      throw new Error(
        t("extensions.cancelBeforeUninstall", { name: "Lightpanda" }),
      );
    this.store.setPreference("lightpanda", "0");
    await withDiskErrorCode(rm(this.managedPath, { force: true }));
    await withDiskErrorCode(
      rm(join(this.dir, "install.json"), { force: true }),
    );
    this.versions.delete(this.managedPath);
    this.failure = undefined;
    await this.changed();
    return this.status();
  }

  cancelInstall() {
    this.installing?.abort.abort();
  }

  cancelInstallAndReadStatus() {
    this.cancelInstall();
    return this.status();
  }

  async shutdown(): Promise<void> {
    this.cancelInstall();
    await Promise.all([this.completion, this.removal]);
  }

  install(): Promise<BrowserStatus> {
    if (this.removal)
      return Promise.reject(
        new Error(t("extensions.uninstalling", { name: "Lightpanda" })),
      );
    if (this.completion) return this.completion;
    const abort = new AbortController();
    const deadline = AbortSignal.timeout(
      this.options.installTimeoutMs ?? 300_000,
    );
    const signal = AbortSignal.any([abort.signal, deadline]);
    const promise = this.download(signal)
      .then(
        () => {
          this.store.setPreference("lightpanda", "1");
          this.failure = undefined;
        },
        (error) => {
          this.failure = abort.signal.aborted
            ? { code: "cancelled" }
            : deadline.aborted
              ? { code: "network", detail: "Installation timed out" }
              : error instanceof InstallError
                ? {
                    code: error.code,
                    detail:
                      error.message === error.code ? undefined : error.message,
                  }
                : {
                    code: "network",
                    detail:
                      error instanceof Error ? error.message : String(error),
                  };
        },
      )
      .finally(() => {
        this.installing = undefined;
        this.progress = undefined;
      })
      .then(async () => {
        const status = await this.status();
        await this.changed();
        return status;
      })
      .finally(() => {
        this.completion = undefined;
      });
    this.installing = { abort };
    this.completion = promise;
    this.progress = { received: 0 };
    void this.changed();
    return promise;
  }

  private async download(signal: AbortSignal) {
    const asset = this.asset;
    if (!asset) throw new InstallError("unsupported");
    const published = await this.publishedAsset(asset, signal);
    signal.throwIfAborted();
    await withDiskErrorCode(mkdir(this.dir, { recursive: true }));
    const partial = join(this.dir, `.lightpanda-${crypto.randomUUID()}.part`);
    const metadata = `${partial}.json`;
    try {
      await this.downloadVerified(published, partial, signal);
      await this.activate(published, partial, metadata, signal);
    } finally {
      await withDiskErrorCode(rm(partial, { force: true }));
      await withDiskErrorCode(rm(metadata, { force: true }));
    }
  }

  private get fetcher() {
    return this.options.fetch || fetch;
  }

  private async publishedAsset(asset: string, signal: AbortSignal): Promise<PublishedAsset> {
    const release = await fetchLatestRelease({
      fetcher: this.fetcher,
      url: this.options.releaseUrl || officialRelease.latest,
      signal,
      createError: createInstallError,
      metadataLimitMessage: "Response exceeds 1048576 bytes",
      includeStatusWhenBodyMissing: false,
    });
    const published = findVerifiedReleaseAsset(release, {
      name: asset,
      downloadPrefix: this.options.downloadPrefix || officialRelease.downloads,
      maxBytes: this.options.maxDownloadBytes,
      createError: createInstallError,
    });
    return { ...published, name: asset, tag: release?.tag_name };
  }

  private downloadVerified(published: PublishedAsset, partial: string, signal: AbortSignal) {
    return downloadVerifiedReleaseAsset(published, {
      fetcher: this.fetcher,
      destination: partial,
      mode: 0o700,
      signal,
      createError: createInstallError,
      sizeMismatchMessage: "Release asset size does not match Content-Length",
      sizeLimitMessage: "Release asset exceeds its size limit",
      describeChecksumMismatch: (expected, actual) => `${expected} ≠ ${actual}`,
      onProgress: (progress, shouldNotify) => {
        this.progress = progress;
        if (shouldNotify) void this.changed();
      },
    });
  }

  private async activate(
    published: PublishedAsset,
    partial: string,
    metadata: string,
    signal: AbortSignal,
  ) {
    await withDiskErrorCode(chmod(partial, 0o755));
    const checked = await versionOf(
      partial,
      signal,
      this.options.versionTimeoutMs,
    );
    signal.throwIfAborted();
    if (!checked.version) throw new InstallError("version", checked.failure);
    const record = {
      version: checked.version,
      tag: published.tag,
      asset: published.name,
      url: published.url,
      sha256: published.sha256,
      installedAt: new Date().toISOString(),
    };
    await withDiskErrorCode(
      writeFile(metadata, JSON.stringify(record, null, 2), {
        mode: 0o600,
        flag: "wx",
      }),
    );
    signal.throwIfAborted();
    await withDiskErrorCode(rename(partial, this.managedPath));
    this.versions.delete(this.managedPath);
    await withDiskErrorCode(rename(metadata, join(this.dir, "install.json")));
  }

  configured(
    engine: EngineId,
    options: Pick<SessionOptions, "cwd" | "originCwd" | "mcp">,
  ) {
    return hasUserLightpanda(engine, options, this.options.home);
  }

  async prepare(options: SessionOptions, engine: EngineId) {
    try {
      if (!this.enabled || (await this.configured(engine, options))) return;
      const found = await this.detect();
      if (!found || !this.enabled) return;
      options.mcp = {
        ...options.mcp,
        [serverName]: this.server(found.executable),
      };
      options.instructions +=
        "\n\n" +
        "A headless browser is available as the MCP server `lightpanda` (goto, markdown, links, click, fill, screenshot, evaluate…). Use it to open and read web pages, including local servers. It is a separate process for this session: pages and cookies are not shared with other agents. " +
        "Use the agent's native search for web research and Lightpanda to open, read and interact with pages, including those that run JavaScript or are served locally. " +
        "Lightpanda screenshots are text renderings without CSS colours, fonts or images. Use a browser with graphical rendering to verify visual UI design.";
    } catch {}
  }

  server(executable: string): PortableMcp {
    return {
      type: "stdio",
      command: executable,
      args: ["mcp"],
      env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" },
    };
  }
}
