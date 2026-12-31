import { run as runProcess } from "../process/process";

export const codegraphEnvironment = {
  CODEGRAPH_TELEMETRY: "0",
  CODEGRAPH_NO_UPDATE_CHECK: "1",
  DO_NOT_TRACK: "1",
  CODEGRAPH_DIR: ".codegraph",
  CODEGRAPH_DAEMON_INTERNAL: "",
  CODEGRAPH_NO_DAEMON: "0",
  NO_COLOR: "1",
};

export const serveLimits = {
  CODEGRAPH_QUERY_POOL_SIZE: "3",
  CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: "60000",
};

export async function runCodegraph(
  args: string[],
  options: {
    cwd: string;
    signal: AbortSignal;
    version?: boolean;
    env?: Record<string, string>;
  },
) {
  const result = await runProcess(args, {
    cwd: options.cwd,
    signal: options.signal,
    env: { ...codegraphEnvironment, ...options.env },
    timeoutMs: Infinity,
    maxOutput: options.version ? 4096 : 64 * 1024,
    keep: "tail",
  });
  if (options.version && result.truncated)
    throw new Error("Version output exceeds its size limit");
  return {
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr,
    code: result.code,
  };
}

export interface VersionProbe {
  cwd: string;
  timeout?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

export async function versionOf(
  executable: string,
  { cwd, timeout = 10_000, signal, env }: VersionProbe,
) {
  const deadline = AbortSignal.timeout(timeout);
  const probe = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const result = await runCodegraph([executable, "--version"], {
    cwd,
    signal: probe,
    version: true,
    env,
  });
  const version = /^\s*v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)\s*$/.exec(
    result.stdout,
  )?.[1];
  if (result.code !== 0 || !version)
    throw new Error("CodeGraph did not return a valid version");
  return version;
}
