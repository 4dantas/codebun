import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  machineHealth,
  recordManualCheck,
  refreshHealth,
  monitorInterval,
} from "../src/host/execution/health";
import * as preferences from "../src/host/execution/preferences";
import * as platform from "../src/host/execution/podman-platform";
import * as podmanQuery from "../src/host/execution/podman-query";
import { serveProbe } from "../src/host/machines/ssh-probe-worker";

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  setSystemTime();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

test("a verified SSH connection without Podman is available only for direct tasks", () => {
  const machine = {
    id: "manual-check",
    name: "Manual",
    kind: "ssh" as const,
    accounts: ["codex"],
  };
  const checkedAt = Date.now();
  recordManualCheck(machine, {
    status: "bunMissing",
    checkedAt: checkedAt - 1,
  });
  expect(machineHealth(machine)?.status).toBe("offline");
  recordManualCheck(machine, {
    status: "connected",
    checkedAt,
    podman: false,
    cpus: 4,
    latencyMs: 27,
  });
  expect(machineHealth(machine)).toMatchObject({
    status: "setup",
    engines: [],
    cpus: 4,
    latencyMs: 27,
  });
  recordManualCheck(machine, { status: "denied", checkedAt: checkedAt - 1 });
  expect(machineHealth(machine)?.status).toBe("setup");
});

test("one probe answers for every image and volume, and none runs without podman", async () => {
  const inspect = spyOn(platform, "inspectPodmanPlatform");
  const query = spyOn(podmanQuery, "queryPodman").mockImplementation(
    async (parameters) => (parameters.at(-1) === "present" ? [] : undefined),
  );
  spies.push(inspect, query);
  const request = {
    action: "probe",
    images: ["present", "absent"],
    volumes: ["present"],
  } as const;
  inspect.mockResolvedValue({ status: "available", platform: "linux" });
  expect(
    await serveProbe({
      ...request,
      images: [...request.images],
      volumes: ["present"],
    }),
  ).toMatchObject({ images: ["present"], volumes: ["present"] });
  query.mockClear();
  inspect.mockResolvedValue({ status: "install", platform: "linux" });
  const bare = await serveProbe({ action: "probe", images: ["present"] });
  expect(bare).toMatchObject({ runtimes: [], images: [] });
  expect(bare.cpus).toBeGreaterThan(0);
  expect(query).not.toHaveBeenCalled();
});

test.skipIf(process.platform === "win32")(
  "monitoring shares one query per machine, backs off and skips disabled ones",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "codebun-health-"));
    const originalPath = process.env.PATH;
    const log = join(root, "requests");
    const reply = JSON.stringify({
      status: "install",
      platform: "linux",
      architecture: "x64",
      browser: false,
      runtimes: [],
      hasImage: false,
      cpus: 8,
    });
    const transport = (answer: string) =>
      writeFile(
        join(root, "ssh"),
        `#!/bin/sh\nprintf 'CODEBUN_SSH_READY\\n'\nread -r bundle\nread -r request\necho "$request" >> ${log}\n${answer}\n`,
        { mode: 0o700 },
      );
    const machine = { id: "ssh-one", name: "one", kind: "ssh" as const };
    const disabled = { id: "ssh-off", name: "off", kind: "ssh" as const };
    spies.push(
      spyOn(preferences, "executionPolicy").mockReturnValue({
        remoteTargets: [machine.id],
        credentials: true,
        internet: true,
      } as ReturnType<typeof preferences.executionPolicy>),
      spyOn(preferences, "listMachines").mockReturnValue([machine, disabled]),
      spyOn(preferences, "machineDirectory").mockReturnValue(root),
    );
    const count = async () =>
      (await readFile(log, "utf8")).trim().split("\n").length;
    const core = {} as Parameters<typeof refreshHealth>[0];
    const start = Date.now();
    const at = async (seconds: number) => {
      setSystemTime(new Date(start + seconds * 1000));
      await refreshHealth(core, 15_000);
      return count();
    };
    try {
      process.env.PATH = root + delimiter + originalPath;
      await writeFile(
        join(root, "connection.json"),
        JSON.stringify({ kind: "ssh", address: "build", name: "one" }),
      );
      await transport(`echo '${reply}'`);
      await Promise.all([refreshHealth(core), refreshHealth(core)]);
      expect(await count()).toBe(1);
      expect(machineHealth(machine)).toMatchObject({
        status: "setup",
        cpus: 8,
        engines: [],
      });
      expect(await at(5)).toBe(1);
      await transport("exit 255");
      expect(await at(16)).toBe(2);
      expect(await at(32)).toBe(2);
      expect(await at(47)).toBe(3);
      expect(await at(92)).toBe(3);
      expect(machineHealth(machine)?.status).toBe("offline");
      await transport(`echo '${reply}'`);
      await refreshHealth(core);
      expect(await count()).toBe(4);
      expect(machineHealth(machine)?.status).toBe("setup");
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

test("active work accelerates only its own machine and the visible execution panel", () => {
  const active = new Map([
    ["task", { state: "running", executionTarget: "busy" }],
  ]);
  const core = { main: {}, taskList: { active } } as unknown as Parameters<
    typeof monitorInterval
  >[0];
  const busy = { id: "busy", name: "one" };
  const idle = { id: "idle", name: "two" };
  expect(monitorInterval(core, busy, false)).toBe(15000);
  expect(monitorInterval(core, idle, true)).toBe(30000);
  expect(monitorInterval(core, idle, false)).toBe(120000);
});
