import { spawn } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string | Uint8Array;
  timeoutMs?: number;
  maxOutput?: number;
  keep?: "head" | "tail";
  keepDescendantsOnSuccess?: boolean;
  signal?: AbortSignal;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
}

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

const group = process.platform !== "win32";

export function killProcessGroup(pid: number) {
  if (!group) {
    Bun.spawnSync(["taskkill", "/pid", String(pid), "/t", "/f"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function didCommandSucceed(argv: string[]) {
  return Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore", windowsHide: true }).exitCode === 0;
}

export function spawnPipedProcess(
  argv: string[],
  options: Pick<RunOptions, "cwd" | "env">,
) {
  return Bun.spawn(argv, {
    cwd: options.cwd,
    detached: true,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...options.env },
  });
}

export function spawnDetachedProcess(
  argv: string[],
  options: Pick<RunOptions, "cwd" | "env"> = {},
) {
  Bun.spawn(argv, {
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
  }).unref();
}

export function spawnDebuggingPipeProcess(argv: string[], env: Record<string, string> = {}) {
  return spawn(argv[0]!, argv.slice(1), {
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    detached: group,
    windowsHide: true,
  });
}

export async function run(argv: string[], options: RunOptions = {}): Promise<RunResult> {
  options.signal?.throwIfAborted();
  const limit = options.maxOutput ?? 16 * 1024 * 1024;
  const input = options.input;
  const child = Bun.spawn(argv, {
    cwd: options.cwd,
    windowsHide: true,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdin: input === undefined ? "ignore" : typeof input === "string" ? Buffer.from(input) : input,
    stdout: "pipe",
    stderr: "pipe",
    detached: group,
  });
  let timedOut = false;
  const stop = () => killProcessGroup(child.pid);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const timer =
    Number.isFinite(timeoutMs) &&
    setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([
      captureOutput(child.stdout, "stdout", options, limit),
      captureOutput(child.stderr, "stderr", options, limit),
      child.exited,
    ]);
    options.signal?.throwIfAborted();
    return {
      code,
      stdout: stdout.output,
      stderr: stderr.output.toString(),
      timedOut,
      truncated: stdout.truncated || stderr.truncated,
    };
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    if (!options.keepDescendantsOnSuccess || child.exitCode !== 0) stop();
  }
}

async function captureOutput(
  stream: ReadableStream<Uint8Array>,
  streamName: "stdout" | "stderr",
  options: RunOptions,
  limit: number,
): Promise<{ output: Buffer; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  let tail = Buffer.alloc(0);
  const decoder = options.onOutput && new TextDecoder();
  const reader = stream.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) return { output: options.keep === "tail" ? tail : Buffer.concat(chunks), truncated };
    if (decoder) options.onOutput!(streamName, decoder.decode(chunk, { stream: true }));
    if (totalBytes + chunk.length > limit) truncated = true;
    if (options.keep === "tail") tail = Buffer.concat([tail, chunk]).subarray(-limit);
    else if (totalBytes < limit) chunks.push(chunk.subarray(0, limit - totalBytes));
    totalBytes += chunk.length;
  }
}

export async function git(repository: string, gitArguments: string[], env: Record<string, string> = {}, timeoutMs = 120_000) {
  const result = await run(["git", "-C", repository, ...gitArguments], {
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    timeoutMs,
    maxOutput: 256 * 1024 * 1024,
  });
  if (result.timedOut) throw new Error(`Git ${gitArguments[0]}: timed out`);
  if (result.truncated) throw new Error(`Git ${gitArguments[0]}: output too large`);
  if (result.code !== 0) throw new Error(`Git ${gitArguments[0]}: ${result.stderr.trim()}`);
  return result.stdout;
}
