import { type RunResult } from "../../../../src/adapters/process/process";

export const ROOTLESS_FORMAT = "{{.Host.Security.Rootless}}";

export const PODMAN_ERROR = 125;

export function didSucceed(response: RunResult) {
  return response.code === 0 && !response.timedOut && !response.truncated;
}

export function readOutput(response: RunResult) {
  return didSucceed(response) ? response.stdout.toString().trim() : undefined;
}

export function readRows(response: RunResult): unknown[] | undefined {
  const output = readOutput(response);
  if (output === undefined) return;
  try {
    const rows: unknown = JSON.parse(output);
    if (Array.isArray(rows)) return rows;
  } catch {
    return;
  }
}

export function isRecord(candidate: unknown): candidate is Record<string, unknown> {
  return typeof candidate === "object" && candidate !== null;
}

export function rejectedCommand(stderr: string): RunResult {
  return {
    code: PODMAN_ERROR,
    stdout: Buffer.alloc(0),
    stderr,
    timedOut: false,
    truncated: false,
  };
}

export function isExecutorRuntime(
  runtime: string | undefined,
): runtime is "krun" | "crun" {
  return runtime === "krun" || runtime === "crun";
}

export function readRuntimeProbe(parameters: string[]) {
  const [flag, runtime, ...query] = parameters;
  const [command, formatFlag, format] = query;
  const isRootlessQuery =
    command === "info" &&
    formatFlag === "--format" &&
    format === ROOTLESS_FORMAT;
  if (
    parameters.length === 5 &&
    flag === "--runtime" &&
    isExecutorRuntime(runtime) &&
    isRootlessQuery
  )
    return runtime;
}

export function isUnknownFlag(response: RunResult, flag: string) {
  return (
    response.code !== 0 &&
    !response.timedOut &&
    !response.truncated &&
    response.stderr.trim().split(/\r?\n/, 1)[0] ===
      `Error: unknown flag: ${flag}`
  );
}
