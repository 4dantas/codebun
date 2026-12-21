import { runExecutorPodman } from "./podman-platform";

const PROBE_TIMEOUT_MS = 5000;
const RUNTIMES = ["krun", "crun"] as const;

export type PodmanQuery = (
  parameters: string[],
) => Promise<string[] | undefined>;

export async function queryPodman(parameters: string[]) {
  try {
    const response = await runExecutorPodman(["podman", ...parameters], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (response.code === 0 && !response.truncated && !response.timedOut)
      return response.stdout.toString().trim().split(/\r?\n/).filter(Boolean);
  } catch {
    return undefined;
  }
}

export async function availableRuntimes(query: PodmanQuery) {
  const enabled = await Promise.all(
    RUNTIMES.map(async (runtime) => {
      const rootless = await query([
        "--runtime",
        runtime,
        "info",
        "--format",
        "{{.Host.Security.Rootless}}",
      ]);
      return rootless?.[0] === "true";
    }),
  );
  return RUNTIMES.filter((_, index) => enabled[index]);
}
