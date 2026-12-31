import type { BrowserErrorCode } from "../../domain/managed-tools";
import { rethrowAsDiskError } from "../process/disk-error";
import { run } from "../process/process";
import type { VerifiedReleaseAsset } from "../updates/verified-release-asset";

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

export interface PublishedAsset extends VerifiedReleaseAsset {
  name: string;
  tag?: string;
}

export class InstallError extends Error {
  constructor(
    readonly code: BrowserErrorCode,
    detail?: string,
  ) {
    super(detail || code);
  }
}

export const createInstallError = (code: BrowserErrorCode, detail?: string) =>
  new InstallError(code, detail);

export async function versionOf(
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

export const withDiskErrorCode = <T>(operation: Promise<T>) =>
  rethrowAsDiskError(operation, (message) => new InstallError("disk", message));
