import { t } from "../../i18n/core";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { OutcomeUnknownError } from "../../domain/types";
import { run } from "../process/process";
import { releaseScopeWhenGone, scopeAgentCommand } from "../process/agent-scope";
export { OutcomeUnknownError } from "../../domain/types";
export class NativeRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "NativeRpcError";
  }
}
const detailOf = (errorData: unknown) =>
  typeof errorData === "string" ? errorData.trim() : undefined;
const discardStderrThatMayHoldSecrets = () => {};
const ignoreWriteRacingChildExit = () => {};

const runningGroupLeaders = new Set<number>();
process.on("exit", () => {
  for (const pid of runningGroupLeaders) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
});

export class RpcProcess extends EventEmitter {
  readonly process: ChildProcessWithoutNullStreams;
  private nextRequestId = 1;
  private closed = false;
  private closing?: Promise<void>;
  private reaping?: Promise<void>;
  private pending = new Map<
    string,
    {
      resolve: (result: any) => void;
      reject: (error: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  handler?: (
    method: string,
    params: any,
    id: string | number,
  ) => Promise<unknown>;
  constructor(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    super();
    const scoped = scopeAgentCommand(command, args, env);
    this.process = spawn(scoped.command, scoped.args, {
      cwd,
      env: scoped.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    releaseScopeWhenGone(this.process, scoped);
    const stdoutLines = createInterface({ input: this.process.stdout });
    stdoutLines.on("line", (line) => {
      try {
        this.receive(JSON.parse(line));
      } catch (error) {
        this.emit("diagnostic", t("rpc.invalidResponse"));
      }
    });
    this.process.stderr.on("data", discardStderrThatMayHoldSecrets);
    this.process.stdin.on("error", ignoreWriteRacingChildExit);
    this.process.on("error", (error) => this.fail(error));
    if (this.process.pid !== undefined && process.platform !== "win32")
      runningGroupLeaders.add(this.process.pid);
    this.process.on("exit", (code) => {
      if (this.process.pid !== undefined)
        runningGroupLeaders.delete(this.process.pid);
      this.reaping ??= this.terminateProcessGroup();
      this.fail(
        new OutcomeUnknownError(
          t("rpc.processExited", { code: code ?? t("rpc.signal") }),
        ),
      );
    });
  }
  private fail(error: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const pendingRequest of this.pending.values()) {
      clearTimeout(pendingRequest.timer);
      pendingRequest.reject(error);
    }
    this.pending.clear();
    this.emit("closed", error);
  }
  private receive(message: any) {
    if (message.method) {
      if (message.id !== undefined) {
        void (
          this.handler?.(message.method, message.params, message.id) ??
          Promise.reject(new Error(t("rpc.unsupportedMethod")))
        ).then(
          (result) => this.write({ jsonrpc: "2.0", id: message.id, result }),
          (error) =>
            this.write({
              jsonrpc: "2.0",
              id: message.id,
              error:
                error instanceof NativeRpcError && error.code !== undefined
                  ? { code: error.code, message: error.message }
                  : { code: -32603, message: String(error) },
            }),
        );
      } else this.emit("notification", message.method, message.params);
      return;
    }
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    this.pending.delete(String(message.id));
    clearTimeout(pending.timer);
    if (message.error)
      pending.reject(
        new NativeRpcError(
          [message.error.message || t("rpc.protocolError"), detailOf(message.error.data)]
            .filter(Boolean)
            .join(": "),
          message.error.code,
        ),
      );
    else pending.resolve(message.result);
  }
  private write(message: unknown) {
    if (!this.closed && this.process.stdin.writable)
      this.process.stdin.write(JSON.stringify(message) + "\n");
  }
  notify(method: string, params: unknown = {}) {
    this.write({ jsonrpc: "2.0", method, params });
  }
  request<T = any>(
    method: string,
    params: unknown = {},
    timeout = 30000,
  ): Promise<T> {
    if (this.closed)
      return Promise.reject(new Error(t("rpc.connectionClosed")));
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = timeout
        ? setTimeout(() => {
            this.pending.delete(String(id));
            reject(new OutcomeUnknownError(t("rpc.timeout", { method })));
          }, timeout)
        : undefined;
      this.pending.set(String(id), { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }
  close(): Promise<void> {
    return (this.closing ??= this.stop().finally(() => {
      this.closing = undefined;
    }));
  }
  private signalProcessGroup(signal: NodeJS.Signals | 0) {
    const pid = this.process.pid;
    if (pid === undefined) return false;
    try {
      if (process.platform === "win32") this.process.kill(signal || 0);
      else process.kill(-pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
      return false;
    }
  }

  private async terminateProcessGroup() {
    if (!this.signalProcessGroup("SIGTERM")) return;
    for (let check = 0; check < 20 && this.signalProcessGroup(0); check++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    this.signalProcessGroup("SIGKILL");
  }

  private async stop() {
    this.process.stdin.end();
    const exited = () =>
      this.process.pid === undefined ||
      this.process.exitCode !== null ||
      this.process.signalCode !== null;
    const wait = (milliseconds: number) =>
      new Promise<void>((resolve) => {
        const finishWaiting = () => {
          clearTimeout(timer);
          this.process.off("exit", finishWaiting);
          resolve();
        };
        const timer = setTimeout(finishWaiting, milliseconds);
        this.process.once("exit", finishWaiting);
      });
    try {
      if (exited()) return;
      await wait(1000);
      if (exited()) return;
      this.signalProcessGroup("SIGTERM");
      await wait(2000);
      if (exited()) return;
      this.signalProcessGroup("SIGKILL");
      await wait(1000);
      if (!exited()) {
        const error = new OutcomeUnknownError(t("rpc.closeUnconfirmed"));
        this.fail(error);
        throw error;
      }
    } finally {
      await this.reaping;
      this.process.stdout.destroy();
      this.process.stderr.destroy();
    }
  }
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
export async function executableProbe(command: string) {
  const executable = Bun.which(command);
  if (!executable) return {};
  try {
    const { stdout } = await run([executable, "--version"], {
      timeoutMs: 5000,
    });
    return { executable, version: stdout.toString().trim() };
  } catch {
    return { executable };
  }
}
