import { expect, test } from "bun:test";
import { estimateTaskResources, fitExecutorLimits } from "../src/host/execution/executor-capacity";
import type { run, RunResult } from "../../src/adapters/process/process";

const limits = { cpu: 4, memoryMiB: 8192, diskGiB: 20 };
const GIB = 1024 ** 3;

function podmanReporting(
  stdout: string,
  overrides: Partial<RunResult> = {},
): typeof run {
  return async () => ({
    code: 0,
    stdout: Buffer.from(stdout),
    stderr: "",
    timedOut: false,
    truncated: false,
    ...overrides,
  });
}

test("slot estimates do not become remote container limits", async () => {
  const unlimited = { cpu: null, memoryMiB: null, diskGiB: null };
  const probe = podmanReporting(`2 ${4 * GIB}`);
  expect(estimateTaskResources(unlimited)).toEqual({ cpu: 4, memoryMiB: 4096, diskGiB: 20 });
  expect(await fitExecutorLimits(unlimited, probe)).toEqual(unlimited);
  expect(await fitExecutorLimits({ ...limits, cpu: null }, probe)).toEqual({
    cpu: null, memoryMiB: 3072, diskGiB: 20,
  });
  expect(await fitExecutorLimits({ ...unlimited, cpu: 4 }, probe)).toEqual({
    ...unlimited, cpu: 2,
  });
});

test("asks podman for CPU count and total memory only", async () => {
  const commands: string[][] = [];
  await fitExecutorLimits(limits, async (argv) => {
    commands.push(argv);
    return podmanReporting(`8 ${16 * GIB}`)(argv);
  });
  expect(commands).toEqual([
    ["podman", "info", "--format", "{{.Host.CPUs}} {{.Host.MemTotal}}"],
  ]);
});

test("keeps the policy as ceiling on a larger host", async () => {
  expect(
    await fitExecutorLimits(limits, podmanReporting(`32 ${64 * GIB}\n`)),
  ).toEqual(limits);
});

test("fits a small host, reserving memory and rounding down", async () => {
  expect(
    await fitExecutorLimits(limits, podmanReporting(`2 ${4 * GIB - 1}`)),
  ).toEqual({ cpu: 2, memoryMiB: 3071, diskGiB: 20 });
});

test("never zeroes the memory budget on a host smaller than the reserve", async () => {
  expect(
    (await fitExecutorLimits(limits, podmanReporting(`1 ${GIB}`))).memoryMiB,
  ).toBe(512);
  expect(
    (
      await fitExecutorLimits(
        limits,
        podmanReporting(`1 ${1535 * 1024 * 1024}`),
      )
    ).memoryMiB,
  ).toBe(767);
  expect(
    (await fitExecutorLimits(limits, podmanReporting(`1 ${1024 * 1024}`)))
      .memoryMiB,
  ).toBe(1);
});

test("preserves the limits when the probe is unavailable or malformed", async () => {
  const unavailable: (typeof run)[] = [
    () => {
      throw new Error("probe failed");
    },
    async () => {
      throw new Error("podman not found");
    },
    podmanReporting(`2 ${GIB}`, { code: 125 }),
    podmanReporting(`2 ${GIB}`, { timedOut: true }),
    podmanReporting(`2 ${GIB}`, { truncated: true }),
    ...[
      "",
      "2",
      "<no value> <no value>",
      "0 0",
      `0 ${GIB}`,
      "2 1",
      `-2 ${GIB}`,
      `2.5 ${GIB}`,
      "2 4e9",
      `2 ${GIB} 7`,
    ].map((stdout) => podmanReporting(stdout)),
  ];
  for (const execute of unavailable)
    expect(await fitExecutorLimits(limits, execute)).toEqual(limits);
});
