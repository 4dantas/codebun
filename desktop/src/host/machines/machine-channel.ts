import { type SshDestination } from "./ssh-password";
import { remoteFailure } from "./failure";
import {
  killProcessGroup,
  spawnPipedProcess,
} from "../../../../src/adapters/process/process";
import { invalidateSshConnection } from "./ssh-connections";
import { workerLine } from "./worker-bundles";
import type { MachineRequest } from "./requests";
import { READY_MARKER, MachineFailure, connectionFailure, prepareSshCommand } from "./ssh-command";

export const MAX_LINE_BYTES = 32 * 1024 * 1024;

export const MAX_DIAGNOSTIC_BYTES = 4096;

export const PROBE_TIMEOUT_MS = 30_000;

export const MAX_GREETING_BYTES = 64 * 1024;

export class UnsupportedSharing extends Error {}

export type PendingReply = ReturnType<typeof Promise.withResolvers<unknown>>;

export class MachineChannel {
  private pending?: PendingReply;
  private isProbing = false;
  private readonly ready = Promise.withResolvers<void>();
  private greeting: string | undefined = "";
  private readonly lifetime = new AbortController();
  readonly ended = this.lifetime.signal;
  private chunks: Buffer[] = [];
  private received = 0;
  private diagnostic = "";

  private constructor(
    private readonly child: ReturnType<typeof spawnPipedProcess>,
  ) {
    void this.monitor().catch(() => this.close());
  }

  private async monitor() {
    const [exitCode] = await Promise.all([
      this.child.exited,
      this.child.stdout.pipeTo(
        new WritableStream<Uint8Array>({
          write: (chunk) => this.receive(Buffer.from(chunk)),
        }),
      ),
      this.child.stderr.pipeTo(
        new WritableStream<Uint8Array>({
          write: (chunk) => {
            this.diagnostic = (
              this.diagnostic + Buffer.from(chunk).toString()
            ).slice(-MAX_DIAGNOSTIC_BYTES);
          },
        }),
      ),
    ]);
    this.close(
      this.greeting !== undefined || this.isProbing
        ? connectionFailure(exitCode, this.diagnostic, this.greeting)
        : undefined,
    );
  }

  static async open(
    address: SshDestination,
    signal?: AbortSignal,
    action: MachineRequest["action"] = "login",
  ) {
    const bundle = await workerLine(action);
    try {
      return await this.connect(address, signal, bundle, true);
    } catch (failure) {
      if (!(failure instanceof UnsupportedSharing)) throw failure;
      signal?.throwIfAborted();
      return this.connect(address, signal, bundle, false);
    }
  }

  private static async connect(
    address: SshDestination,
    signal: AbortSignal | undefined,
    bundle: string,
    share: boolean,
  ) {
    signal?.throwIfAborted();
    const client = Bun.which("ssh", { PATH: process.env.PATH });
    if (!client) throw new MachineFailure("sshMissing");
    const { parameters, askpass, socket } = await prepareSshCommand(
      address,
      undefined,
      share,
    );
    try {
      signal?.throwIfAborted();
      const env = { LC_ALL: "C", ...askpass?.environment };
      const channel = new MachineChannel(
        spawnPipedProcess([client, ...parameters], { env }),
      );
      if (askpass)
        channel.ended.addEventListener("abort", askpass.close, { once: true });
      try {
        await channel.waitForBun(signal);
      } catch (failure) {
        if (
          socket &&
          /bad configuration option: control|controlpath too long|unix_listener:|mux_client_request_session:|control socket connect\(/i.test(
            channel.diagnostic,
          )
        ) {
          if (typeof address !== "string" && address.profile)
            invalidateSshConnection(address.profile);
          throw new UnsupportedSharing();
        }
        throw failure;
      }
      channel.writeLine(bundle);
      return channel;
    } catch (failure) {
      askpass?.close();
      throw failure;
    }
  }

  private async waitForBun(signal?: AbortSignal) {
    const abort = () => this.close(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(
      () => this.close(new MachineFailure("timedOut")),
      PROBE_TIMEOUT_MS,
    );
    try {
      await this.ready.promise;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }

  private writeLine(line: string) {
    try {
      this.child.stdin.write(line);
      void Promise.resolve(this.child.stdin.flush()).catch(() => undefined);
    } catch {
      if (this.child.exitCode === null) this.close();
    }
  }

  private receive(chunk: Buffer) {
    if (this.greeting !== undefined) {
      this.greeting += chunk.toString();
      if (this.greeting.length > MAX_GREETING_BYTES)
        return this.close(new MachineFailure("workerFailed"));
      if (this.greeting.includes(READY_MARKER + "\n")) {
        this.greeting = undefined;
        this.ready.resolve();
      }
      return;
    }
    this.received += chunk.length;
    if (this.received > MAX_LINE_BYTES || !this.pending) return this.close();
    this.chunks.push(chunk);
    if (chunk.indexOf(10) < 0) return;
    try {
      const reply = JSON.parse(Buffer.concat(this.chunks).toString());
      this.chunks = [];
      this.received = 0;
      if (reply?.error && this.isProbing)
        this.pending.reject(new MachineFailure("workerFailed"));
      else if (reply?.error) this.pending.reject(remoteFailure(reply));
      else this.pending.resolve(reply);
    } catch {
      this.close(
        this.isProbing ? new MachineFailure("workerFailed") : undefined,
      );
    }
  }

  async request(request: object, timeoutMs: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.pending || this.ended.aborted) throw new MachineFailure("offline");
    const line = JSON.stringify(request) + "\n";
    if (Buffer.byteLength(line) > MAX_LINE_BYTES)
      throw new Error("Machine request too large");
    const abort = () => this.close(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    this.isProbing =
      "action" in request &&
      (request.action === "probe" || request.action === "agents");
    const timeout = setTimeout(
      () =>
        this.close(this.isProbing ? new MachineFailure("timedOut") : undefined),
      timeoutMs,
    );
    this.pending = Promise.withResolvers<unknown>();
    try {
      this.writeLine(line);
      return await this.pending.promise;
    } catch (failure) {
      if (failure instanceof MachineFailure)
        throw new MachineFailure(failure.status, true);
      throw failure;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      this.pending = undefined;
      this.isProbing = false;
    }
  }

  close(failure: unknown = new MachineFailure("offline")) {
    if (this.ended.aborted) return;
    this.lifetime.abort();
    this.ready.reject(failure);
    this.pending?.reject(failure);
    if (this.child.exitCode === null) killProcessGroup(this.child.pid);
  }
}
