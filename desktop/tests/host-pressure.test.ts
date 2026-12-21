import { describe, expect, test } from "bun:test";
import {
  classifyHostPressure,
  collectDescendants,
  parseMemoryInfo,
  parseProcessStat,
  parseResidentBytes,
  parseStall,
  pickHeaviestAgent,
  type HostReading,
} from "../src/host/services/host-pressure";

const GIBIBYTE = 1024 ** 3;

const calmReading: HostReading = {
  memoryAvailableBytes: 20 * GIBIBYTE,
  memoryTotalBytes: 31 * GIBIBYTE,
  memoryStall: { someAverage10: 0, fullAverage10: 0 },
  cpuStall: { someAverage10: 2, fullAverage10: 0 },
  ioStall: { someAverage10: 1, fullAverage10: 0 },
};

const heavyAgent = { actorId: "heavy", memoryBytes: 6 * GIBIBYTE, cpuPercent: 10 };
const busyAgent = { actorId: "busy", memoryBytes: 1 * GIBIBYTE, cpuPercent: 300 };

describe("host pressure classification", () => {
  test("a calm machine reports nothing", () => {
    expect(classifyHostPressure(calmReading, [heavyAgent])).toBeNull();
  });

  test("low disk space alone never raises an agent warning", () => {
    const reading = {
      ...calmReading,
      volumes: [
        { path: "/tmp", freeBytes: 4.9 * GIBIBYTE, totalBytes: 16 * GIBIBYTE },
        { path: "/work", freeBytes: 0.2 * GIBIBYTE, totalBytes: 100 * GIBIBYTE },
      ],
    };
    expect(classifyHostPressure(reading, [heavyAgent])).toBeNull();
  });

  test("I/O stalls still identify the busiest agent", () => {
    const reading = { ...calmReading, ioStall: { someAverage10: 80, fullAverage10: 75 } };
    expect(classifyHostPressure(reading, [heavyAgent, busyAgent])).toMatchObject({
      kinds: ["io"],
      severity: "critical",
      heaviest: busyAgent,
    });
  });

  test("low available memory is a warning, then critical", () => {
    const warning = classifyHostPressure({ ...calmReading, memoryAvailableBytes: 2.5 * GIBIBYTE }, [heavyAgent]);
    expect(warning?.kinds).toEqual(["memory"]);
    expect(warning?.severity).toBe("warning");
    const critical = classifyHostPressure({ ...calmReading, memoryAvailableBytes: 0.5 * GIBIBYTE }, [heavyAgent]);
    expect(critical?.severity).toBe("critical");
  });

  test("memory stall alone raises memory pressure", () => {
    const stalled = classifyHostPressure({ ...calmReading, memoryStall: { someAverage10: 50, fullAverage10: 45 } }, []);
    expect(stalled).toMatchObject({ kinds: ["memory"], severity: "critical" });
  });

  test("the most severe kind comes first", () => {
    const mixed = classifyHostPressure(
      { ...calmReading, memoryAvailableBytes: 2.5 * GIBIBYTE, cpuStall: { someAverage10: 90, fullAverage10: 0 } },
      [],
    );
    expect(mixed?.kinds).toEqual(["cpu", "memory"]);
  });

  test("missing readings are ignored", () => {
    const sparse: HostReading = { ...calmReading, memoryAvailableBytes: null, memoryTotalBytes: null, memoryStall: null, cpuStall: null, ioStall: null };
    expect(classifyHostPressure(sparse, [])).toBeNull();
  });
});

describe("heaviest agent", () => {
  test("memory pressure picks the agent using the most memory", () => {
    expect(pickHeaviestAgent([busyAgent, heavyAgent], ["memory"])?.actorId).toBe("heavy");
  });

  test("processor-bound pressure picks the busiest agent", () => {
    expect(pickHeaviestAgent([heavyAgent, busyAgent], ["cpu", "io"])?.actorId).toBe("busy");
  });

  test("no agents yields none", () => {
    expect(pickHeaviestAgent([], ["memory"])).toBeUndefined();
  });

  test("the classified pressure carries the heaviest agent", () => {
    const pressure = classifyHostPressure({ ...calmReading, memoryAvailableBytes: 1 * GIBIBYTE }, [busyAgent, heavyAgent]);
    expect(pressure?.heaviest?.actorId).toBe("heavy");
  });
});

describe("fake /proc text", () => {
  test("meminfo", () => {
    const text = "MemTotal:       32000000 kB\nMemFree: 100 kB\nMemAvailable:    4000000 kB\n";
    expect(parseMemoryInfo(text)).toEqual({ availableBytes: 4000000 * 1024, totalBytes: 32000000 * 1024 });
  });

  test("pressure files", () => {
    const text = "some avg10=12.50 avg60=3.00 avg300=1.00 total=99\nfull avg10=4.25 avg60=1.00 avg300=0.00 total=9\n";
    expect(parseStall(text)).toEqual({ someAverage10: 12.5, fullAverage10: 4.25 });
    expect(parseStall("")).toBeNull();
  });

  test("process stat with spaces and parentheses in the name", () => {
    const fields = ["S", "42", ...Array(9).fill("0"), "150", "50", ...Array(10).fill("0")];
    expect(parseProcessStat(`7 (my (agent) x) ${fields.join(" ")}`)).toEqual({ parentPid: 42, ticks: 200 });
  });

  test("resident memory", () => {
    expect(parseResidentBytes("Name:\tx\nVmRSS:\t   2048 kB\n")).toBe(2048 * 1024);
    expect(parseResidentBytes("Name:\tkernel\n")).toBe(0);
  });

  test("a process tree includes every descendant", () => {
    const childrenOf = new Map([[1, [2, 3]], [2, [4]], [9, [10]]]);
    expect(collectDescendants(1, childrenOf).sort()).toEqual([1, 2, 3, 4]);
  });
});
