import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

type ProcessSample = {
  pid: number;
  ppid: number;
  name: string;
  rssBytes: number | null;
  pssBytes: number | null;
};

const kilobytes = (text: string, key: string) => {
  const kilobytes = text.match(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m"))?.[1];
  return kilobytes === undefined ? null : Number(kilobytes) * 1024;
};

function sum(samples: ProcessSample[], key: "rssBytes" | "pssBytes") {
  const measured = samples.flatMap((sample) =>
    sample[key] === null ? [] : [sample[key]!],
  );
  return {
    sumBytes: measured.length
      ? measured.reduce((total, bytes) => total + bytes, 0)
      : null,
    measuredProcesses: measured.length,
    complete: measured.length === samples.length,
  };
}

export async function processTreeUsage(
  rootPid: number,
  procDirectory = "/proc",
) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1)
    throw new Error("Expected a positive process PID");
  if (process.platform !== "linux")
    return {
      available: false as const,
      reason: "Process trees require Linux /proc",
      rootPid,
    };
  const entries = await readdir(procDirectory);
  const known = new Map<number, ProcessSample>();
  await Promise.all(
    entries
      .filter((processDirectoryName) => /^\d+$/.test(processDirectoryName))
      .map(async (processDirectoryName) => {
        const text = await readFile(
          join(procDirectory, processDirectoryName, "status"),
          "utf8",
        ).catch(() => undefined);
        if (!text) return;
        const ppid = text.match(/^PPid:\s+(\d+)$/m)?.[1];
        const name = text.match(/^Name:\s+(.+)$/m)?.[1];
        if (ppid === undefined || name === undefined) return;
        const pid = Number(processDirectoryName);
        known.set(pid, {
          pid,
          ppid: Number(ppid),
          name,
          rssBytes: kilobytes(text, "VmRSS"),
          pssBytes: null,
        });
      }),
  );
  if (!known.has(rootPid))
    return {
      available: false as const,
      reason: "Root process exited or is unreadable",
      rootPid,
    };
  const children = new Map<number, ProcessSample[]>();
  for (const sample of known.values()) {
    const siblings = children.get(sample.ppid) ?? [];
    siblings.push(sample);
    children.set(sample.ppid, siblings);
  }
  const included = new Set<number>();
  const processes: ProcessSample[] = [known.get(rootPid)!];
  for (let index = 0; index < processes.length; index++) {
    const sample = processes[index]!;
    included.add(sample.pid);
    for (const child of children.get(sample.pid) ?? [])
      if (!included.has(child.pid)) processes.push(child);
  }
  await Promise.all(
    processes.map(async (sample) => {
      const text = await readFile(
        join(procDirectory, String(sample.pid), "smaps_rollup"),
        "utf8",
      ).catch(() => "");
      sample.pssBytes = kilobytes(text, "Pss");
    }),
  );
  processes.sort((a, b) => a.pid - b.pid);
  return {
    available: true as const,
    rootPid,
    sampledAt: new Date().toISOString(),
    scope: "root-and-descendants" as const,
    processes,
    rss: sum(processes, "rssBytes"),
    pss: sum(processes, "pssBytes"),
  };
}
