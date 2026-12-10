import { mkdirSync, readlinkSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { stateDirectory } from "../storage/store";

export async function nameProcess(name: string) {
  if (process.platform !== "linux") return;
  const { writeFileSync } = await import("node:fs");
  const processLabel = Buffer.from(name).subarray(0, 15);
  for (const path of [`/proc/self/task/${process.pid}/comm`, "/proc/thread-self/comm"])
    try { writeFileSync(path, processLabel); } catch {}
}

export function namedTool(
  name: string,
  command: string[],
): { cmd: string[]; argv0?: string } {
  const unmodifiedCommand = { cmd: command };
  if (process.platform !== "linux") return unmodifiedCommand;
  const executable = Bun.which(command[0]!, { PATH: process.env.PATH });
  if (!executable) return unmodifiedCommand;
  try {
    const directory = join(
      stateDirectory(), "processes",
      createHash("sha256").update(executable).digest("hex").slice(0, 12),
    );
    const executableAlias = join(directory, name.slice(0, 15));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      symlinkSync(executable, executableAlias);
    } catch {
      if (readlinkSync(executableAlias) !== executable) return unmodifiedCommand;
    }
    return { cmd: [executableAlias, ...command.slice(1)], argv0: `${name}/${basename(executable)}` };
  } catch {
    return unmodifiedCommand;
  }
}
