import {
  describePrivateCommand,
  privateExitCode,
  privateCommandSchema,
} from "../../../../src/adapters/mcp/private-command";
import { machineDirectory } from "../execution/preferences";
import { MachineFailure, prepareSshCommand } from "./channel";
import { savedSshDestination } from "./profiles";
import { destinationAddress } from "./ssh-password";

export function privateSshInvocation(argv: string[], directory?: string) {
  const quote = (argument: string) => "'" + argument.replaceAll("'", "'\\''") + "'";
  if (directory && !directory.startsWith("/")) throw new MachineFailure("workerFailed");
  const enterDirectory = directory ? "CDPATH='' cd " + quote(directory) + " && " : "";
  return enterDirectory + "exec " + argv.map(quote).join(" ");
}

export function preparePrivateSshCommand(
  machineId: string,
  command: string,
  args: string[],
  directory?: string,
) {
  const action = privateCommandSchema.parse({ command, args, directory, machine_id: machineId });
  const target = savedSshDestination(machineDirectory(machineId));
  if (!target) throw new MachineFailure("offline");
  const argv = [action.command, ...action.args];
  const transfer = privateSshInvocation(argv, directory);
  const client = Bun.which("ssh");
  if (!client) throw new MachineFailure("sshMissing");
  return {
    destination: "SSH · " + destinationAddress(target) + " · " + machineId,
    operation: describePrivateCommand(argv, directory),
    async execute(secret: string) {
      const { parameters, askpass } = await prepareSshCommand(target, { transfer }, false);
      try {
        return await privateExitCode([client, ...parameters], secret, {
          env: { LC_ALL: "C", ...askpass?.environment },
        });
      } finally {
        askpass?.close();
      }
    },
  };
}
