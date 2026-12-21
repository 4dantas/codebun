import { run } from "../../../../src/adapters/process/process";
import {
  hasSharedConnection,
  invalidateSshConnection,
} from "./ssh-connections";
import {
  MachineFailure,
  prepareSshCommand,
  connectionFailure,
} from "./channel";
import { checkSsh } from "./probe";
import {
  downloadRuntime,
  runtimeVersion,
  type RuntimePackage,
} from "./runtime-package";
import type { SshDestination } from "./ssh-password";

const sshFailure = 255;
const transferTimeoutMs = 180_000;
const maxSetupOutput = 64 * 1024;
export const installCommand = [
  "set -eu",
  "umask 077",
  "unset TAR_OPTIONS",
  'case "$HOME" in /*) ;; *) exit 1;; esac',
  'directory="$HOME/.local/share/codebun/runtime/' + runtimeVersion + '"',
  'for folder in "$HOME/.local/share/codebun" "$HOME/.local/share/codebun/runtime" "$directory"; do [ ! -L "$folder" ] || exit 1; done',
  'mkdir -p "$directory"',
  '[ ! -L "$directory" ] && [ ! -L "$directory/bun" ] || exit 1',
  'candidate=$(mktemp "$directory/.bun.XXXXXXXX")',
  "trap 'rm -f \"$candidate\"' EXIT",
  'tar -xOz -f - package/bin/bun > "$candidate"',
  'chmod 700 "$candidate"',
  '[ "$("$candidate" --version)" = "' + runtimeVersion + '" ]',
  '[ ! -d "$directory/bun" ] || exit 1',
  'mv -f "$candidate" "$directory/bun"',
  "echo CODEBUN_RUNTIME_INSTALLED",
].join("; ");

async function installRuntime(
  destination: SshDestination,
  name: RuntimePackage,
) {
  const archive = await downloadRuntime(name).catch(() => {
    throw new MachineFailure("runtimeDownloadFailed");
  });
  const client = Bun.which("ssh", { PATH: process.env.PATH });
  if (!client) throw new MachineFailure("sshMissing");
  const { parameters, askpass } = await prepareSshCommand(
    destination,
    { transfer: installCommand },
    hasSharedConnection(destination),
  );
  try {
    const transfer = await run([client, ...parameters], {
      env: { LC_ALL: "C", ...askpass?.environment },
      input: archive,
      maxOutput: maxSetupOutput,
      timeoutMs: transferTimeoutMs,
    });
    if (transfer.timedOut) throw new MachineFailure("timedOut");
    if (transfer.code === sshFailure)
      throw connectionFailure(transfer.code, transfer.stderr);
    if (
      transfer.code !== 0 ||
      transfer.truncated ||
      !transfer.stdout
        .toString()
        .trimEnd()
        .endsWith("CODEBUN_RUNTIME_INSTALLED")
    )
      throw new MachineFailure("runtimeInstallFailed");
  } finally {
    askpass?.close();
  }
}

async function prepareConnection(destination: SshDestination) {
  try {
    return await checkSsh(destination);
  } catch (failure) {
    if (!(failure instanceof MachineFailure) || failure.status !== "bunMissing")
      throw failure;
    if (!failure.runtime) throw new MachineFailure("runtimeUnsupported");
    await installRuntime(destination, failure.runtime);
    return checkSsh(destination);
  }
}

export async function connectSsh(
  destination: SshDestination,
  prepareRuntime = false,
) {
  if (prepareRuntime !== true) return checkSsh(destination);
  const profile = crypto.randomUUID();
  const login =
    typeof destination === "string" ? { address: destination } : destination;
  try {
    return await prepareConnection({ ...login, profile });
  } finally {
    invalidateSshConnection(profile);
  }
}
