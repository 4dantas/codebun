import { expect, test } from "bun:test";
import {
  findAutopilotMemoryRefusal,
  isAutopilotMemoryLow,
  parseLinuxMemory,
} from "../../src/domain/autopilot/memory";

test("reserves at least four GiB beyond the requested VM limit", () => {
  expect(findAutopilotMemoryRefusal({ totalMiB: 8192, availableMiB: 6144 }, 2048)).toBeUndefined();
  expect(findAutopilotMemoryRefusal({ totalMiB: 8192, availableMiB: 6143 }, 2048))
    .toEqual({ reason: "memory", availableMiB: 6143, neededMiB: 6144 });
});

test("reserves a quarter of a larger host and flags half that reserve as low", () => {
  expect(findAutopilotMemoryRefusal({ totalMiB: 65536, availableMiB: 18432 }, 2048)).toBeUndefined();
  expect(findAutopilotMemoryRefusal({ totalMiB: 65536, availableMiB: 18431 }, 2048)?.neededMiB).toBe(18432);
  expect(isAutopilotMemoryLow({ totalMiB: 65536, availableMiB: 8192 })).toBeFalse();
  expect(isAutopilotMemoryLow({ totalMiB: 65536, availableMiB: 8191 })).toBeTrue();
  expect(isAutopilotMemoryLow({ totalMiB: 8192, availableMiB: 2047 })).toBeTrue();
});

test("reads MemAvailable from Linux instead of MemFree and rejects incomplete readings", () => {
  expect(parseLinuxMemory("MemTotal: 8388608 kB\nMemFree: 1 kB\nMemAvailable: 6291456 kB\n"))
    .toEqual({ totalMiB: 8192, availableMiB: 6144 });
  expect(() => parseLinuxMemory("MemTotal: 8388608 kB\nMemFree: 1 kB\n")).toThrow("host memory");
  expect(() => parseLinuxMemory("MemTotal: 1 kB\nMemAvailable: 2 kB\n")).toThrow("host memory");
});
