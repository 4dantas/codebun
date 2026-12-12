import type { PipedSubprocess } from "bun";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  didCommandSucceed,
  killProcessGroup,
  run,
  spawnPipedProcess,
} from "../../../../src/adapters/process/process";
import type { Child, HostContext } from "../api/host";

const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const ABORTED_PROCESS_EXIT_CODE = 137;
const STDERR_TAIL_LENGTH = 2000;

interface ProcessContext {
  slot: {
    readonly abort: AbortController;
    readonly closed: boolean;
    readonly children: Set<PipedSubprocess>;
  };
  maxOutputLength: number;
  root(): string;
  resolveDirectory(path?: string): string;
  assertEnabled(): void;
  callback(work: () => unknown): void;
  runReported(work: () => unknown): void;
}

export function createProcessOperations(
  context: ProcessContext,
): Pick<HostContext, "exec" | "spawn" | "which" | "didCommandSucceed"> {
  const { slot, maxOutputLength } = context;
  return {
    async exec(command, options = {}) {
      const streamed = { stdout: 0, stderr: 0 };
      const processResult = await run(command.map(String), {
        cwd: context.resolveDirectory(options.cwd),
        env: options.env,
        input: options.input,
        timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxOutput: maxOutputLength,
        signal: slot.abort.signal,
        onOutput:
          options.onOutput &&
          ((stream, text) => {
            if (slot.closed || streamed[stream] >= maxOutputLength) return;
            const chunk = text.slice(0, maxOutputLength - streamed[stream]);
            streamed[stream] += chunk.length;
            context.callback(() => options.onOutput!(stream, chunk));
          }),
      }).catch((error) => {
        if (slot.abort.signal.aborted)
          return {
            code: ABORTED_PROCESS_EXIT_CODE,
            stdout: Buffer.alloc(0),
            stderr: "",
          };
        throw error;
      });
      return {
        code: processResult.code,
        stdout: processResult.stdout.toString(),
        stderr: processResult.stderr,
      };
    },
    spawn(command, options = {}) {
      const cwd = context.resolveDirectory(options.cwd);
      const child = spawnPipedProcess(command.map(String), {
        cwd,
        env: options.env,
      });
      slot.children.add(child);
      return createChildHandle(context, child);
    },
    didCommandSucceed(command) {
      context.assertEnabled();
      return didCommandSucceed(command);
    },
    which(name) {
      context.assertEnabled();
      if (isAbsolute(name)) return existsSync(name) ? name : undefined;
      const localBinary = join(context.root(), "node_modules/.bin", name);
      return (
        Bun.which(name) ?? (existsSync(localBinary) ? localBinary : undefined)
      );
    },
  };
}

function createChildHandle(
  context: ProcessContext,
  child: PipedSubprocess,
): Child {
  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const exitListeners = new Set<
    (code: number | null, stderr: string) => void
  >();
  let stderrText = "";
  const decoder = new TextDecoder();
  context.runReported(() =>
    pumpChildStream(child.stdout, (chunk) =>
      dataListeners.forEach((listener) =>
        context.callback(() => listener(chunk)),
      ),
    ),
  );
  const stderrDrained = pumpChildStream(child.stderr, (chunk) => {
    stderrText = (stderrText + decoder.decode(chunk, { stream: true })).slice(
      -STDERR_TAIL_LENGTH,
    );
  });
  context.runReported(() =>
    child.exited.then(async (code) => {
      killProcessGroup(child.pid);
      context.slot.children.delete(child);
      await stderrDrained;
      for (const listener of exitListeners)
        context.callback(() => listener(code, stderrText));
    }),
  );
  return {
    write: (chunk) => {
      context.assertEnabled();
      child.stdin.write(chunk);
      child.stdin.flush();
    },
    onData: (listener) => {
      context.assertEnabled();
      dataListeners.add(listener);
    },
    onExit: (listener) => {
      context.assertEnabled();
      exitListeners.add(listener);
    },
    kill: () => killProcessGroup(child.pid),
  };
}

async function pumpChildStream(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: Uint8Array) => void,
) {
  const reader = stream.getReader();
  for (;;) {
    const { done, value: chunk } = await reader
      .read()
      .catch(() => ({ done: true, value: undefined }));
    if (done || !chunk) return;
    onChunk(chunk);
  }
}
