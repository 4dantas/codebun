import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RtkInstallErrorCode, RtkStatus } from "../../domain/rtk";
import { rethrowAsDiskError } from "../process/disk-error";
import { run } from "../process/process";
import { githubRelease } from "../updates/github-release";
import { extractBundle } from "../updates/release-archive";
import {
  downloadVerifiedReleaseAsset,
  fetchLatestRelease,
  findVerifiedReleaseAsset,
  readStableReleaseVersion,
} from "../updates/verified-release-asset";

export interface RtkInstallOptions {
  dir?: string;
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  installTimeoutMs?: number;
  versionTimeoutMs?: number;
  maxDownloadBytes?: number;
}

const officialRelease = githubRelease("rtk-ai/rtk");
const probeTimeoutMs = 5000;
const maxProbeOutputBytes = 4096;
const maxArchiveEntries = 20;
const maxExtractedBytes = 128 * 1024 * 1024;

export function rtkAssetName(platform: string, arch: string) {
  const target =
    platform === "linux"
      ? "unknown-linux-musl"
      : platform === "darwin"
        ? "apple-darwin"
        : undefined;
  const cpu =
    arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  return target && cpu ? `rtk-oss-${cpu}-${target}.tar.gz` : undefined;
}

export class RtkInstallError extends Error {
  constructor(
    readonly code: RtkInstallErrorCode,
    detail = code as string,
  ) {
    super(detail);
  }
}

const createInstallError = (code: RtkInstallErrorCode, detail?: string) =>
  new RtkInstallError(code, detail);

export const withRtkDiskError = <T>(operation: Promise<T>) =>
  rethrowAsDiskError(operation, (message) =>
    createInstallError("disk", message),
  );

export async function probeRtkVersion(
  executable: string,
  timeoutMs = probeTimeoutMs,
  signal?: AbortSignal,
) {
  const options = { timeoutMs, signal, maxOutput: maxProbeOutputBytes };
  const [named, rewrite] = await Promise.all([
    run([executable, "--version"], options),
    run([executable, "rewrite", "--help"], options),
  ]);
  signal?.throwIfAborted();
  const version = /\d+\.\d+\S*/.exec(named.stdout.toString())?.[0];
  if (
    named.code === 0 &&
    rewrite.code === 0 &&
    !named.truncated &&
    !rewrite.truncated
  )
    return version;
}

interface InstallRtkRequest {
  asset: string;
  destination: string;
  signal: AbortSignal;
  options: RtkInstallOptions;
  onProgress: (progress: NonNullable<RtkStatus["progress"]>) => void;
}

async function fetchRtkAsset(request: InstallRtkRequest) {
  const fetcher = request.options.fetch ?? fetch;
  const release = await fetchLatestRelease({
    url: officialRelease.latest,
    fetcher,
    signal: request.signal,
    createError: createInstallError,
  });
  readStableReleaseVersion(release, createInstallError);
  return findVerifiedReleaseAsset(release, {
    name: request.asset,
    downloadPrefix: officialRelease.downloads,
    exactTagPath: true,
    maxBytes: request.options.maxDownloadBytes,
    createError: createInstallError,
  });
}

async function extractRtkExecutable(
  archive: string,
  stage: string,
  signal: AbortSignal,
) {
  try {
    await extractBundle({
      archive,
      destination: stage,
      root: undefined,
      signal,
      maxBytes: maxExtractedBytes,
      maxEntries: maxArchiveEntries,
    });
    return join(stage, "rtk");
  } catch (error) {
    signal.throwIfAborted();
    throw createInstallError(
      "archive",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function verifyRtkExecutable(
  executable: string,
  request: InstallRtkRequest,
) {
  const version = await probeRtkVersion(
    executable,
    request.options.versionTimeoutMs,
    request.signal,
  ).catch((error) => {
    request.signal.throwIfAborted();
    throw createInstallError(
      "version",
      error instanceof Error ? error.message : String(error),
    );
  });
  if (!version) throw createInstallError("version");
}

export async function installRtkExecutable(request: InstallRtkRequest) {
  const published = await fetchRtkAsset(request);
  const { destination, signal, options } = request;
  signal.throwIfAborted();
  const directory = dirname(destination);
  await withRtkDiskError(mkdir(directory, { recursive: true }));
  const stage = await withRtkDiskError(mkdtemp(join(directory, ".install-")));
  try {
    const archive = join(stage, request.asset);
    await downloadVerifiedReleaseAsset(published, {
      fetcher: options.fetch ?? fetch,
      destination: archive,
      mode: 0o600,
      signal,
      createError: createInstallError,
      onProgress: request.onProgress,
    });
    const executable = await extractRtkExecutable(archive, stage, signal);
    await verifyRtkExecutable(executable, request);
    signal.throwIfAborted();
    await withRtkDiskError(rename(executable, destination));
  } finally {
    await withRtkDiskError(rm(stage, { force: true, recursive: true }));
  }
}

export function installationFailure(error: unknown, abort: AbortSignal, deadline: AbortSignal): RtkStatus["error"] {
  if (abort.aborted) return { code: "cancelled" };
  if (deadline.aborted) return { code: "network", detail: "Installation timed out" };
  if (error instanceof RtkInstallError)
    return { code: error.code, detail: error.message === error.code ? undefined : error.message };
  return { code: "network", detail: error instanceof Error ? error.message : String(error) };
}
