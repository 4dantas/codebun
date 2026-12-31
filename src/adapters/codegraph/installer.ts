import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CodegraphStatus } from "../../domain/managed-tools";
import { githubRelease } from "../updates/github-release";
import { extractBundle } from "../updates/release-archive";
import {
  downloadVerifiedReleaseAsset,
  fetchLatestRelease,
  findVerifiedReleaseAsset,
  readStableReleaseVersion,
  type VerifiedReleaseAsset,
} from "../updates/verified-release-asset";
import { CodegraphError, createCodegraphError, withDiskErrorCode } from "./errors";
import { versionOf } from "./process";
import type { CodegraphOptions } from "./options";

const officialRelease = githubRelease("colbymchenry/codegraph");

export interface CodegraphInstallation {
  dir: string;
  options: CodegraphOptions;
  processEnvironment: Record<string, string>;
  signal: AbortSignal;
  onProgress: (progress: CodegraphStatus["progress"], shouldNotify: boolean) => void;
}

interface PublishedRelease extends VerifiedReleaseAsset {
  version: string;
  tag: string;
  asset: string;
}

interface StagedBundle {
  published: PublishedRelease;
  bundle: string;
  stage: string;
}

async function publishedRelease(
  asset: string,
  { options, signal }: CodegraphInstallation,
): Promise<PublishedRelease> {
  const release = await fetchLatestRelease({
    fetcher: options.fetch || fetch,
    url: options.releaseUrl || officialRelease.latest,
    signal,
    createError: createCodegraphError,
  });
  const { tag, version } = readStableReleaseVersion(release, createCodegraphError);
  const published = findVerifiedReleaseAsset(release, {
    name: asset,
    downloadPrefix: options.downloadPrefix || officialRelease.downloads,
    exactTagPath: true,
    maxBytes: options.maxDownloadBytes,
    createError: createCodegraphError,
  });
  return { ...published, version, tag, asset };
}

function downloadVerified(
  published: PublishedRelease,
  archive: string,
  { options, signal, onProgress }: CodegraphInstallation,
) {
  return downloadVerifiedReleaseAsset(published, {
    fetcher: options.fetch || fetch,
    destination: archive,
    mode: 0o600,
    signal,
    createError: createCodegraphError,
    onProgress,
  });
}

async function unpack(
  { published, bundle }: StagedBundle,
  archive: string,
  { options, signal }: CodegraphInstallation,
) {
  try {
    await extractBundle({
      archive,
      destination: bundle,
      root: published.asset.replace(/\.tar\.gz$/, ""),
      signal,
      maxBytes: options.maxExtractedBytes,
      maxEntries: options.maxArchiveEntries,
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new CodegraphError(
      "archive",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function assertBundleVersion(
  { published, bundle, stage }: StagedBundle,
  { options, signal, processEnvironment }: CodegraphInstallation,
) {
  let reported: string;
  try {
    reported = await versionOf(join(bundle, "bin/codegraph"), {
      cwd: stage,
      timeout: options.versionTimeoutMs,
      signal,
      env: processEnvironment,
    });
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

async function activate(
  { published, bundle, stage }: StagedBundle,
  { dir, signal }: CodegraphInstallation,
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
  await withDiskErrorCode(mkdir(join(dir, "versions"), { recursive: true }));
  const name = `${version}-${crypto.randomUUID()}`;
  const retained = join(dir, "versions", name);
  await withDiskErrorCode(rename(bundle, retained));
  let isCommitted = false;
  try {
    await withDiskErrorCode(
      symlink(join("versions", name), join(stage, "current")),
    );
    signal.throwIfAborted();
    await withDiskErrorCode(rename(join(stage, "current"), join(dir, "current")));
    isCommitted = true;
  } finally {
    if (!isCommitted)
      await withDiskErrorCode(rm(retained, { force: true, recursive: true }));
  }
}

export async function installLatestCodegraph(
  asset: string,
  installation: CodegraphInstallation,
) {
  const { dir, signal } = installation;
  const published = await publishedRelease(asset, installation);
  signal.throwIfAborted();
  await withDiskErrorCode(mkdir(dir, { recursive: true }));
  const stage = await withDiskErrorCode(mkdtemp(join(dir, ".install-")));
  try {
    const archive = join(stage, "bundle.tar.gz");
    await downloadVerified(published, archive, installation);
    const staged = { published, bundle: join(stage, "bundle"), stage };
    await unpack(staged, archive, installation);
    await assertBundleVersion(staged, installation);
    await activate(staged, installation);
  } finally {
    await withDiskErrorCode(rm(stage, { force: true, recursive: true }));
  }
}
