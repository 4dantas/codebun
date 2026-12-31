import {
  destinationAddress,
  prepareAskpass,
  type SshDestination,
} from "./ssh-password";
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
import type { MachineReport } from "../../contracts/machines";
import { parseSshAddress } from "./address";

export const BUN_MISSING = 127;

export const SSH_FAILURE = 255;

export const READY_MARKER = "CODEBUN_SSH_READY";

export const bootstrap = [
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

export const remoteCommand =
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

export type SessionCommand = string | { transfer: string };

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

export class MachineFailure extends Error {
  constructor(
    readonly status: MachineReport["status"],
    readonly submitted = false,
    readonly runtime?: RuntimePackage,
  ) {
    super("Machine connection failed: " + status);
  }
}

export const DIAGNOSTIC_STATUSES: [RegExp, MachineReport["status"]][] = [
  [/connection timed out|operation timed out/i, "timedOut"],
  [/connection refused/i, "refused"],
  [/could not resolve hostname/i, "unknownHost"],
  [/host key verification failed|remote host identification has changed/i, "untrusted"],
  [/permission denied|authentication failed/i, "denied"],
];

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
  const status = DIAGNOSTIC_STATUSES.find(([pattern]) => pattern.test(diagnostic))?.[1];
  return new MachineFailure(status ?? "offline");
}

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
