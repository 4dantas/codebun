import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processTreeUsage } from "../src/host/services/process-diagnostics";

const linux = process.platform === "linux" ? test : test.skip;
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-processes-"));
  const add = async (
    pid: number,
    ppid: number,
    name: string,
    rss: number | null,
    pss: number | null,
  ) => {
    const path = join(directory, String(pid));
    await mkdir(path);
    await writeFile(
      join(path, "status"),
      `Name:\t${name}\nPPid:\t${ppid}\n${rss === null ? "" : `VmRSS:\t${rss} kB\n`}`,
    );
    if (pss !== null)
      await writeFile(
        join(path, "smaps_rollup"),
        `Pss:                ${pss} kB\nPss_Dirty:          0 kB\n`,
      );
  };
  return {
    directory,
    add,
    done: () => rm(directory, { recursive: true, force: true }),
  };
}

linux(
  "tree memory includes launcher, Bun, the UI and nested agents by ancestry, with explicit RSS/PSS sums",
  async () => {
    const harness = await fixture();
    try {
      await harness.add(101, 1, "codebun", 400, 200);
      await harness.add(102, 101, "codebun-host", 100_000, 90_000);
      await harness.add(103, 102, "codebun-ui", 200_000, 150_000);
      await harness.add(104, 102, "codex", 100_000, 95_000);
      await harness.add(105, 104, "codebun-mcp", 40_000, 30_000);
      await harness.add(201, 1, "codebun", 900_000, 800_000);
      const usage = await processTreeUsage(101, harness.directory);
      expect(usage.available).toBe(true);
      if (!usage.available) throw new Error(usage.reason);
      expect(usage.scope).toBe("root-and-descendants");
      expect(usage.processes.map((process) => process.pid)).toEqual([
        101, 102, 103, 104, 105,
      ]);
      expect(usage.rss).toEqual({
        sumBytes: 440_400 * 1024,
        measuredProcesses: 5,
        complete: true,
      });
      expect(usage.pss).toEqual({
        sumBytes: 365_200 * 1024,
        measuredProcesses: 5,
        complete: true,
      });
      const hostOnly = await processTreeUsage(102, harness.directory);
      expect(
        hostOnly.available && hostOnly.processes.map((process) => process.pid),
      ).toEqual([102, 103, 104, 105]);
    } finally {
      await harness.done();
    }
  },
);

linux(
  "unavailable measurements remain null and partial sums identify their coverage",
  async () => {
    const harness = await fixture();
    try {
      await harness.add(101, 1, "codebun-host", 100, null);
      await harness.add(102, 101, "exiting", null, null);
      const usage = await processTreeUsage(101, harness.directory);
      if (!usage.available) throw new Error(usage.reason);
      expect(usage.processes[1]!.rssBytes).toBeNull();
      expect(usage.rss).toEqual({
        sumBytes: 102_400,
        measuredProcesses: 1,
        complete: false,
      });
      expect(usage.pss).toEqual({
        sumBytes: null,
        measuredProcesses: 0,
        complete: false,
      });
      expect(await processTreeUsage(999, harness.directory)).toMatchObject({
        available: false,
        rootPid: 999,
      });
    } finally {
      await harness.done();
    }
  },
);

linux(
  "a live sample measures a real subprocess without signalling it",
  async () => {
    const child = Bun.spawn(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      { stdout: "ignore", stderr: "ignore" },
    );
    try {
      const usage = await processTreeUsage(child.pid);
      if (!usage.available) throw new Error(usage.reason);
      expect(usage.processes).toHaveLength(1);
      expect(usage.processes[0]!.pid).toBe(child.pid);
      expect(usage.rss.sumBytes).toBeGreaterThan(0);
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
      await child.exited;
    }
  },
);

test("invalid PIDs cannot accidentally sample an unrelated tree", async () => {
  for (const pid of [0, -1, 1.5, NaN])
    await expect(processTreeUsage(pid)).rejects.toThrow("positive process PID");
});
