import { resolve } from "node:path";
import { z } from "zod";
import type { MachineInventory } from "../../ports/machine-inventory";
import { run } from "../process/process";
import { t } from "../../i18n/core";

const COMMAND_TIMEOUT_MS = 60_000;
const MAX_PARAMETERS = 64;
const MAX_ARGUMENT_LENGTH = 2048;
export const visibleText = z
  .string()
  .max(MAX_ARGUMENT_LENGTH)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u);
const nonBlank = visibleText.refine((text) => !!text.trim());
export const privateCommandSchema = z
  .object({
    command: nonBlank.refine((command) => !command.startsWith("-")),
    args: z.array(visibleText).max(MAX_PARAMETERS).default([]),
    machine_id: nonBlank.optional(),
    directory: nonBlank.optional(),
  })
  .strict();

export function describePrivateCommand(argv: string[], directory?: string) {
  return JSON.stringify(argv) + (directory ? " · " + JSON.stringify(directory) : "") + " · stdin";
}

export async function privateExitCode(
  argv: string[],
  secret: string,
  options: { cwd?: string; env?: Record<string, string> },
) {
  const execution = await run(argv, {
    ...options,
    input: secret,
    maxOutput: 0,
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (execution.timedOut) throw new Error(t("mcp.privateFailed"));
  return { exitCode: execution.code };
}

export function preparePrivateCommand(
  input: unknown,
  context: { cwd: string; remote?: MachineInventory["preparePrivateCommand"] },
) {
  const { command, args, directory, machine_id: machineId } = privateCommandSchema.parse(input);
  if (machineId !== undefined) {
    if (!context.remote) throw new Error(t("mcp.secretCancelled"));
    return context.remote(machineId, command, args, directory);
  }
  const cwd = nonBlank.parse(resolve(context.cwd, directory ?? "."));
  const executable = Bun.which(command, { cwd });
  if (!executable) throw new Error(t("mcp.invalidToolInput"));
  const argv = [executable, ...args];
  return {
    destination: "Local · " + cwd,
    operation: describePrivateCommand(argv),
    execute: (secret: string) => privateExitCode(argv, secret, { cwd }),
  };
}
