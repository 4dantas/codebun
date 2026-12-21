import {
  destinationAddress,
  prepareAskpass,
  type SshDestination,
} from "./ssh-password";
import { requireCancellation } from "../execution/receipts";
import { remoteFailure } from "./failure";
import {
  killProcessGroup,
  spawnPipedProcess,
} from "../../../../src/adapters/process/process";
import {
  sharedControlPath,
  controlOptions,
  invalidateSshConnection,
} from "./ssh-connections";
import {
  runtimePackage,
  runtimeVersion,
  type RuntimePackage,
} from "./runtime-package";
import { workerLine } from "./worker-bundles";
import type { MachineReport } from "../../contracts/machines";
import { parseSshAddress } from "./address";
import type { MachineRequest } from "./requests";

const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_DIAGNOSTIC_BYTES = 4096;
const JOB_TIMEOUT_MS = 31 * 60_000;
const PROBE_TIMEOUT_MS = 30_000;
const CANCEL_TIMEOUT_MS = 8_000;
const SETUP_TIMEOUT_MS = 12 * 60_000;
const BUN_MISSING = 127;
const SSH_FAILURE = 255;
const MAX_GREETING_BYTES = 64 * 1024;
const READY_MARKER = "CODEBUN_SSH_READY";
const bootstrap = [
  `console.log("${READY_MARKER}")`,
  'import {createInterface} from "node:readline"',
  "const input=createInterface({input:process.stdin,crlfDelay:Infinity})",
  "const lines=input[Symbol.asyncIterator]()",
  'const bundle=Buffer.from((await lines.next()).value,"base64")',
  'const code=new Blob([Bun.gunzipSync(bundle)],{type:"text/javascript"})',
  "const url=URL.createObjectURL(code)",
  "const worker=await import(url)",
  "URL.revokeObjectURL(url)",
  "await worker.serveMachine(lines,bundle)",
  "input.close()",
  "process.stdin.pause()",
].join(";");
export const REMOTE_PATH_EXPORT =
  'export PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin:$HOME/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:/opt/podman/bin"; ';
const remoteCommand =
  REMOTE_PATH_EXPORT +
  "if ! command -v bun >/dev/null; then " +
  'export PATH="$HOME/.local/share/codebun/runtime/' +
  runtimeVersion +
  ':$PATH"; ' +
  "if ! command -v bun >/dev/null; then " +
  'lib=default; if [ "$(uname -s)" = Linux ] && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then ' +
  "if [ -f /lib/ld-musl-x86_64.so.1 ] || [ -f /lib/ld-musl-aarch64.so.1 ]; then lib=musl; fi; fi; " +
  'echo "CODEBUN_RUNTIME $(uname -s) $(uname -m) $lib"; exit 127; fi; fi; ' +
  "exec bun --no-install --no-env-file -e '" +
  bootstrap +
  "'";

type SessionCommand = string | { transfer: string };

export function sshArguments(
  destination: SshDestination,
  sessionCommand?: SessionCommand,
  controlPath?: string,
) {
  const parsed = parseSshAddress(destinationAddress(destination));
  if (!parsed) throw new MachineFailure("invalid");
  return [
    typeof sessionCommand === "string" ? "-tt" : "-T",
    "-a",
    "-x",
    ...(typeof destination === "string" || !destination.readPassword
      ? ["-o", "BatchMode=yes"]
      : [
          "-o",
          "BatchMode=no",
          "-o",
          "PreferredAuthentications=password",
          "-o",
          "PasswordAuthentication=yes",
          "-o",
          "NumberOfPasswordPrompts=1",
        ]),
    "-o",
    "ConnectTimeout=8",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "RemoteCommand=none",
    ...controlOptions(controlPath),
    ...(parsed.port ? ["-p", parsed.port] : []),
    "--",
    parsed.destination,
    typeof sessionCommand === "string"
      ? sessionCommand
      : (sessionCommand?.transfer ?? remoteCommand),
  ];
}

class UnsupportedSharing extends Error {}

export class MachineFailure extends Error {
  constructor(
    readonly status: MachineReport["status"],
    readonly submitted = false,
    readonly runtime?: RuntimePackage,
  ) {
    super("Machine connection failed: " + status);
  }
}

export function connectionFailure(
  exitCode: number | null,
  diagnostic: string,
  greeting?: string,
) {
  if (exitCode === BUN_MISSING)
    return new MachineFailure(
      "bunMissing",
      false,
      runtimePackage(greeting ?? ""),
    );
  if (exitCode !== null && exitCode !== SSH_FAILURE)
    return new MachineFailure("workerFailed");
  if (/connection timed out|operation timed out/i.test(diagnostic))
    return new MachineFailure("timedOut");
  if (/connection refused/i.test(diagnostic))
    return new MachineFailure("refused");
  if (/could not resolve hostname/i.test(diagnostic))
    return new MachineFailure("unknownHost");
  if (
    /host key verification failed|remote host identification has changed/i.test(
      diagnostic,
    )
  )
    return new MachineFailure("untrusted");
  if (/permission denied|authentication failed/i.test(diagnostic))
    return new MachineFailure("denied");
  return new MachineFailure("offline");
}

type PendingReply = ReturnType<typeof Promise.withResolvers<unknown>>;

export async function prepareSshCommand(
  destination: SshDestination,
  sessionCommand?: SessionCommand,
  share = true,
) {
  const password =
    typeof destination !== "string" && destination.readPassword
      ? await destination.readPassword().catch(() => null)
      : undefined;
  if (password !== undefined && !password) {
    if (typeof destination !== "string" && destination.profile)
      invalidateSshConnection(destination.profile);
    throw new MachineFailure("vaultUnavailable");
  }
  const socket = share
    ? sharedControlPath(destination, password ?? undefined)
    : undefined;
  const parameters = sshArguments(destination, sessionCommand, socket);
  const askpass = password ? await prepareAskpass(password) : undefined;
  return { parameters, askpass, socket };
}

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

export async function requestMachine(
  address: SshDestination,
  request: MachineRequest,
  signal?: AbortSignal,
) {
  const channel = await MachineChannel.open(address, signal, request.action);
  const timeout =
    request.action === "probe" || request.action === "agents"
      ? PROBE_TIMEOUT_MS
      : request.action === "execute" ||
          request.action === "workInDirectory" ||
          request.action === "installAgent"
        ? JOB_TIMEOUT_MS
        : SETUP_TIMEOUT_MS;
  try {
    return await channel.request(request, timeout, signal);
  } catch (failure) {
    if (
      signal?.aborted &&
      (request.action === "execute" || request.action === "workInDirectory") &&
      request.receipt
    ) {
      await cancelSshOperation(address, request.receipt);
    }
    throw failure;
  } finally {
    channel.close();
  }
}

export async function cancelSshOperation(
  address: SshDestination,
  receipt: string,
) {
  await requireCancellation(
    requestMachine(
      address,
      { action: "cancel", receipt },
      AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    ),
  );
}
