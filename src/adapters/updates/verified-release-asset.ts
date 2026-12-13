import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { rethrowAsDiskError } from "../process/disk-error";

const maxMetadataBytes = 1024 * 1024;
const maxAssetBytes = 256 * 1024 * 1024;
const progressStepBytes = 1 << 20;

type ReleaseErrorCode =
  "release" | "no-digest" | "network" | "checksum" | "disk";
type CreateReleaseError = (code: ReleaseErrorCode, detail?: string) => Error;

interface ReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string;
  size?: number;
}

interface ReleaseMetadata {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: ReleaseAsset[];
}

export interface VerifiedReleaseAsset {
  url: string;
  sha256: string;
  size: number;
}

interface ReleaseRequest {
  fetcher: typeof fetch;
  url: string;
  signal: AbortSignal;
  createError: CreateReleaseError;
  metadataLimitMessage?: string;
  includeStatusWhenBodyMissing?: boolean;
}

async function readBoundedMetadata(
  body: ReadableStream<Uint8Array>,
  request: ReleaseRequest,
) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      request.signal.throwIfAborted();
      const { done, value: chunk } = await reader.read();
      request.signal.throwIfAborted();
      if (done) return Buffer.concat(chunks).toString("utf8");
      size += chunk.byteLength;
      if (size > maxMetadataBytes)
        throw new Error(
          request.metadataLimitMessage ?? "Release metadata exceeds 1 MiB",
        );
      chunks.push(chunk);
    }
  } finally {
    request.signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function fetchLatestRelease(
  request: ReleaseRequest,
): Promise<ReleaseMetadata | null> {
  const { fetcher, url, signal, createError, includeStatusWhenBodyMissing } =
    request;
  const response = await fetcher(url, {
    signal,
    headers: { accept: "application/vnd.github+json" },
  });
  if (
    !response.ok ||
    (!response.body && includeStatusWhenBodyMissing !== false)
  )
    throw createError("release", `HTTP ${response.status}`);
  if (!response.body) throw createError("release");
  try {
    return JSON.parse(await readBoundedMetadata(response.body, request));
  } catch (error) {
    signal.throwIfAborted();
    throw createError(
      "release",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function readStableReleaseVersion(
  release: ReleaseMetadata | null,
  createError: CreateReleaseError,
) {
  const tag = release?.tag_name;
  const version = /^v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/.exec(
    tag || "",
  )?.[1];
  if (!version || !tag || release?.draft || release?.prerelease)
    throw createError("release", "Invalid stable release version");
  return { tag, version };
}

interface AssetSelection {
  name: string;
  downloadPrefix: string;
  exactTagPath?: boolean;
  maxBytes?: number;
  createError: CreateReleaseError;
}

export function findVerifiedReleaseAsset(
  release: ReleaseMetadata | null,
  selection: AssetSelection,
): VerifiedReleaseAsset {
  const { name, downloadPrefix, exactTagPath, createError } = selection;
  const asset = Array.isArray(release?.assets)
    ? release.assets.find((candidate) => candidate?.name === name)
    : undefined;
  const url = asset?.browser_download_url;
  if (exactTagPath && url !== `${downloadPrefix}${release?.tag_name}/${name}`)
    throw createError("release", "Unexpected release asset URL");
  if (typeof url !== "string") throw createError("release", name);
  if (!url.startsWith(downloadPrefix)) throw createError("release", url);
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest || "")?.[1];
  if (!sha256) throw createError("no-digest");
  const size = asset?.size;
  if (
    size === undefined ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > (selection.maxBytes ?? maxAssetBytes)
  )
    throw createError("release", "Invalid release asset size");
  return { url, sha256, size };
}

interface VerifiedDownload {
  fetcher: typeof fetch;
  destination: string;
  mode: number;
  signal: AbortSignal;
  createError: CreateReleaseError;
  sizeMismatchMessage?: string;
  sizeLimitMessage?: string;
  describeChecksumMismatch?: (expected: string, actual: string) => string;
  onProgress: (
    progress: { received: number; total: number },
    shouldNotify: boolean,
  ) => void;
}

async function openDownloadFile(
  body: ReadableStream<Uint8Array>,
  download: VerifiedDownload,
) {
  try {
    return await rethrowAsDiskError(
      open(download.destination, "wx", download.mode),
      (message) => download.createError("disk", message),
    );
  } catch (error) {
    await body.cancel();
    throw error;
  }
}

export async function downloadVerifiedReleaseAsset(
  asset: VerifiedReleaseAsset,
  download: VerifiedDownload,
) {
  const { fetcher, signal, createError } = download;
  const response = await fetcher(asset.url, { signal });
  if (!response.ok || !response.body)
    throw createError("network", `HTTP ${response.status}`);
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== asset.size) {
    await response.body.cancel();
    throw createError(
      "release",
      download.sizeMismatchMessage ??
        "Content-Length does not match release size",
    );
  }
  const file = await openDownloadFile(response.body, download);
  const stream = Readable.fromWeb(
    response.body as unknown as NodeReadableStream<Uint8Array>,
    { signal },
  );
  const hash = createHash("sha256");
  const diskError = (message: string) => createError("disk", message);
  let received = 0;
  let notified = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      received += chunk.byteLength;
      if (received > asset.size)
        throw createError(
          "release",
          download.sizeLimitMessage ?? "Download exceeds its size limit",
        );
      hash.update(chunk);
      await rethrowAsDiskError(file.writeFile(chunk), diskError);
      const shouldNotify = received - notified > progressStepBytes;
      if (shouldNotify) notified = received;
      download.onProgress({ received, total: asset.size }, shouldNotify);
    }
  } finally {
    stream.destroy();
    await rethrowAsDiskError(file.close(), diskError);
  }
  signal.throwIfAborted();
  if (received !== asset.size)
    throw createError("network", "Incomplete release asset");
  const actual = hash.digest("hex");
  if (actual !== asset.sha256)
    throw createError(
      "checksum",
      download.describeChecksumMismatch?.(asset.sha256, actual),
    );
}
