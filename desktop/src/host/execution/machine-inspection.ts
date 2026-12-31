import type { MachineHealth } from "../../../../src/domain/execution-settings";
import { inspectClient, probeSsh } from "../machines/probe";
import { readExecutorConfig } from "./podman";
import { savedSshDestination } from "../machines/profiles";
import { machineDirectory } from "./preferences";
import { type Machine } from "./health";

export async function inspectMachine(machine: Machine): Promise<MachineHealth> {
  const directory = machineDirectory(machine.id);
  const start = Date.now();
  const timing = () => ({
    checkedAt: Date.now(),
    latencyMs: Date.now() - start,
  });
  try {
    const address = savedSshDestination(directory);
    if (!address) {
      const remote = await inspectClient(directory);
      return {
        ...remote,
        ...timing(),
        status: remote.executor ? "online" : "setup",
      };
    }
    const config = await readExecutorConfig(directory).catch(() => undefined);
    const { images, volumes, ...report } = await probeSsh(address, "probe", {
      images: [...new Set(Object.values(config?.images ?? {}))],
      volumes: [...new Set(Object.values(config?.accounts ?? {}))],
    });
    const available = Object.entries(config?.images ?? {})
      .filter(([engine, image]) => {
        const volume = config!.accounts?.[engine];
        return (
          report.runtimes.includes(config!.runtime) &&
          images?.includes(image) &&
          (volume ? volumes?.includes(volume) : !!config!.secrets[engine])
        );
      })
      .map(([engine]) => engine);
    return {
      ...report,
      ...timing(),
      engines: available,
      status: available.length ? "online" : "setup",
    };
  } catch {
    return { ...timing(), status: "offline" };
  }
}
