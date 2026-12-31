import { run } from "../process/process";

const probeTimeoutMs = 5000;

export async function execWithDeadline(
  command: string[],
  input?: string,
  cwd?: string,
) {
  const { stdout, code } = await run(command, {
    input,
    cwd,
    timeoutMs: probeTimeoutMs,
  });
  return { text: stdout.toString().trim(), code };
}
