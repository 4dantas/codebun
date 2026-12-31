import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOptions, RunResult } from "../../src/adapters/process/process";
import type { AutopilotSetup } from "../src/contracts/autopilot";
import { channelFrameKinds } from "../src/contracts/autopilot-channel";
import type { ScreenVms } from "../src/host/autopilot/screen-vm";
import { encodeFrame, FrameDecoder } from "../src/host/autopilot/vm/frames";
import { readRecipe } from "../src/host/autopilot/vm/image";
import { ScreenVmMemoryError } from "../src/host/autopilot/screen-vm";
import { createScreenVms, type ScreenVmsDependencies } from "../src/host/autopilot/vm";
import { RECIPE_LABEL } from "../src/host/autopilot/vm/podman";

const validId = "1".repeat(64);
const oldId = "2".repeat(64);
const foreignId = "3".repeat(64);
const compilerImage = "docker.io/library/rust@sha256:fixture";
const runtimeImage = "docker.io/library/debian@sha256:fixture";
const removeCompiler = ["image", "rm", "--ignore", compilerImage];
const removeRuntime = ["image", "rm", "--ignore", runtimeImage];
const pruneStages = ["image", "prune", "--force", "--filter", "label=org.codebun.autopilot.stage"];
const files = {
  Containerfile: `FROM ${compilerImage} AS build\nFROM ${runtimeImage} AS runtime\nFROM runtime`,
  "guest/Cargo.toml": '[package]\nname = "guest"',
  "guest/Cargo.lock": "version = 4",
  "guest/src/main.rs": "fn main() {}",
  "chromium-policy.json": "{}",
};
const recipe = readRecipe(files);
const launchArguments = ["--read-only", "--tmpfs", "/home:rw,nosuid,nodev"];
const frame = (message: unknown) => encodeFrame({
  kind: channelFrameKinds.control, stream: 0, payload: Buffer.from(JSON.stringify(message)),
});
const options = () => ({ signal: new AbortController().signal, memoryLimitMiB: 2048, allowsInternet: () => false });

function commandReport(code = 0, stdout = "", stderr = ""): RunResult {
  return { code, stdout: Buffer.from(stdout), stderr, timedOut: false, truncated: false };
}

type FakeConfiguration = {
  podman?: boolean;
  krun?: boolean;
  kvm?: boolean;
  hasCompiler?: boolean;
  buildFails?: boolean;
  bootFails?: boolean;
  rootless?: boolean;
};

function fakeCommands(configuration: FakeConfiguration, events: string[][]) {
  let imageExists = false;
  return async (parameters: string[], execution?: RunOptions) => {
    const argv = parameters.slice(2);
    events.push(argv);
    if (argv[0] === "info") return commandReport(0, configuration.rootless === false ? "false" : "true");
    if (argv[0] === "build") {
      expect(execution?.timeoutMs).toBe(45 * 60_000);
      expect(execution?.signal).toBeInstanceOf(AbortSignal);
      if (configuration.buildFails) return commandReport(125, "", "build rejected");
      for (const [path, contents] of recipe.entries)
        expect(await readFile(join(execution!.cwd!, path), "utf8")).toBe(contents);
      expect(argv).toContain(`${RECIPE_LABEL}=${recipe.hash}`);
      imageExists = true;
      return commandReport();
    }
    if (argv[0] === "volume" && argv[1] === "inspect") return commandReport(0, "true");
    if (argv[0] === "container" && argv[1] === "exists") return commandReport(1);
    if (argv[0] === "image") {
      if (argv[1] === "exists" && (argv[2] === compilerImage || argv[2] === runtimeImage)) return commandReport(configuration.hasCompiler ? 0 : 1);
      if (argv[1] === "exists") return commandReport(imageExists ? 0 : 1);
      if (argv[1] === "inspect") return commandReport(0, `${validId} ${recipe.hash}`);
      if (argv[1] === "ls") {
        expect(argv).toContain(`label=${RECIPE_LABEL}`);
        return commandReport(0, `sha256:${validId}\n${oldId}`);
      }
      if (argv[1] === "rm" && argv.at(-1) === `sha256:${validId}`) imageExists = false;
    }
    return commandReport();
  };
}

function fakeGuest(parameters: string[], bootFails: boolean) {
  const replies = Promise.withResolvers<number>();
  let stdout!: ReadableStreamDefaultController<Uint8Array>;
  const stdoutStream = new ReadableStream<Uint8Array>({
    start(controller) {
      stdout = controller;
      if (bootFails && parameters.includes("/usr/bin/krun")) {
        controller.close();
        replies.resolve(1);
      } else {
        controller.enqueue(frame({ event: "ready", version: 1 }));
      }
    },
  });
  return {
    pid: 123,
    stdout: stdoutStream,
    stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    exited: replies.promise,
    kill: () => replies.resolve(137),
    stdin: {
      write(bytes: Uint8Array) {
        new FrameDecoder().receive(bytes, ({ payload }) => {
          const request = JSON.parse(Buffer.from(payload).toString());
          if (request.command === "screenshot")
            stdout.enqueue(frame({ id: request.id, result: { jpeg: "YWJj", width: 1024, height: 768 } }));
          if (request.command === "shutdown") {
            stdout.enqueue(frame({ id: request.id, result: null }));
            stdout.close();
            replies.resolve(0);
          }
        });
        return bytes.length;
      },
      flush: () => 0,
      end: () => 0,
    },
  };
}

async function withFactory(
  configuration: FakeConfiguration,
  verify: (vms: ScreenVms, launched: string[][], commands: string[][], dependencies: ScreenVmsDependencies) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-autopilot-setup-test-"));
  const launches: string[][] = [];
  const commands: string[][] = [];
  const guests = new Map<string, ReturnType<typeof fakeGuest>>();
  const execute = fakeCommands(configuration, commands);
  const dependencies: ScreenVmsDependencies = {
    directory,
    platform: "linux",
    architecture: "other",
    pid: 321,
    recipe: files,
    launchArguments,
    readProcessStart: async () => "boot:3",
    readMemory: async () => ({ totalMiB: 16384, availableMiB: 12000 }),
    canOpenKvm: async () => configuration.kvm !== false,
    findExecutable: (name) => {
      if (name === "podman" && configuration.podman !== false ||
          name === "krun" && configuration.krun !== false || ["crun", "rpm2cpio", "cpio"].includes(name)) return `/usr/bin/${name}`;
      return null;
    },
    execute: async (parameters, options) => {
      if (parameters[2] === "kill") guests.get(parameters.at(-1)!)?.kill();
      return execute(parameters, options);
    },
    spawnVm: (parameters, execution) => {
      launches.push(parameters);
      const guest = fakeGuest(parameters, !!configuration.bootFails);
      guests.set(parameters[parameters.indexOf("--name") + 1], guest);
      return guest;
    },
    killProcess: () => undefined,
  };
  try {
    await verify(createScreenVms(dependencies), launches, commands, dependencies);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function finishInstallation(vms: ScreenVms, allowsSharedKernel = false) {
  const terminal = Promise.withResolvers<AutopilotSetup>();
  const stages: string[] = [];
  const unsubscribe = vms.onSetupChange(() => {
    void vms.setup().then((setup) => {
      if (setup.status === "installing") stages.push(setup.stage!);
      else terminal.resolve(setup);
    }, terminal.reject);
  });
  try {
    expect(await vms.install({ allowsSharedKernel })).toEqual({ status: "installing", stage: "runtime" });
    return { setup: await terminal.promise, stages };
  } finally {
    unsubscribe();
  }
}

test("reports unsupported operating systems and missing Podman", async () => {
  for (const platform of ["darwin", "win32"]) {
    const vms = createScreenVms({
      platform, recipe: files, launchArguments,
      findExecutable: () => { throw new Error("Unexpected Podman probe"); },
    });
    expect(await vms.setup()).toEqual({ status: "unsupported" });
    expect(await vms.install({})).toEqual({ status: "unsupported" });
  }
  await withFactory({ podman: false }, async (vms, launches) => {
    expect(await vms.setup()).toEqual({ status: "missingPodman" });
    expect(await vms.install({})).toEqual({ status: "missingPodman" });
    expect(launches).toEqual([]);
  });
});

test("reports failure for a non-rootless Podman or when the build fails", async () => {
  await withFactory({ rootless: false }, async (vms) => {
    expect(await vms.setup()).toEqual({ status: "failed", failure: "Autopiloto requires rootless Podman" });
  });
  await withFactory({ buildFails: true }, async (vms, launches) => {
    expect(await vms.setup()).toEqual({ status: "needsInstall", isolation: "microVm" });
    expect(await finishInstallation(vms)).toEqual({
      setup: { status: "failed", failure: "build rejected" }, stages: ["runtime", "image"],
    });
    expect(launches).toEqual([]);
  });
});

test("tests a single bounded krun VM, persists readiness and deletes only older labeled images", async () => {
  await withFactory({}, async (vms, launches, commands, dependencies) => {
    expect(await vms.setup()).toEqual({ status: "needsInstall", isolation: "microVm" });
    const installing = finishInstallation(vms);
    expect(await vms.install({})).toMatchObject({ status: "installing" });
    expect(await installing).toEqual({
      setup: { status: "ready", isolation: "microVm" }, stages: ["runtime", "image", "test"],
    });
    expect(await createScreenVms(dependencies).setup()).toEqual({ status: "ready", isolation: "microVm" });
    expect(launches).toHaveLength(1);
    expect(launches[0]).toContain("--timeout");
    expect(launches[0]).toContain("krun.ram_mib=2048");
    expect(launches[0]).toContain("krun.cpus=2");
    expect(launches[0]).toContain("org.codebun.autopilot.owner=321:boot:3");
    expect(launches[0]).toContain("--network=none");
    expect(launches[0].slice(launches[0].indexOf("--read-only"), launches[0].indexOf("--read-only") + launchArguments.length))
      .toEqual(launchArguments);
    expect(commands).toContainEqual(["image", "rm", `sha256:${oldId}`]);
    expect(commands.some((command) => command.includes(foreignId))).toBeFalse();
    expect(await vms.uninstall()).toEqual({ status: "needsInstall", isolation: "microVm" });
    expect(commands).toContainEqual(["image", "rm", `sha256:${validId}`]);
  });
});

test("frees the space of the compilation and keeps a compiler image the person already had", async () => {
  await withFactory({}, async (vms, _launches, commands) => {
    await finishInstallation(vms);
    expect(commands).toContainEqual(pruneStages);
    expect(commands).toContainEqual(removeCompiler);
    expect(commands).toContainEqual(removeRuntime);
  });
  await withFactory({ hasCompiler: true }, async (vms, _launches, commands) => {
    await finishInstallation(vms);
    expect(commands).not.toContainEqual(removeCompiler);
    expect(commands).not.toContainEqual(removeRuntime);
  });
});

test("a failed build removes its own work containers and never those of another build", async () => {
  const [ours, foreign, running, abandoned, simultaneous] = ["a", "b", "c", "d", "e"].map((digit) => digit.repeat(64));
  const storage = await mkdtemp(join(tmpdir(), "autopilot-storage-"));
  const describeContainer = (id: string, args: Record<string, string>) =>
    Bun.write(join(storage, "overlay-containers", id, "userdata/buildah.json"), JSON.stringify({ Args: args }));
  await Promise.all([describeContainer(ours, { CODEBUN_AUTOPILOT_BUILD: `${process.pid}` }), describeContainer(foreign, {}),
    describeContainer(abandoned, { CODEBUN_AUTOPILOT_BUILD: "999999999" }), describeContainer(simultaneous, { CODEBUN_AUTOPILOT_BUILD: "1" })]);
  try {
    await withFactory({ buildFails: true }, async (_vms, _launches, commands, dependencies) => {
      const vms = createScreenVms({
        ...dependencies,
        execute: async (parameters, execution) => {
          if (parameters.includes("--external"))
            return commandReport(0, [`Storage ${ours}`, `Storage ${foreign}`, `Storage ${abandoned}`, `Storage ${simultaneous}`, `Exited (0) 1 hour ago ${running}`].join("\n"));
          if (parameters.some((parameter) => parameter.includes("GraphRoot"))) return commandReport(0, `${storage}\noverlay`);
          return dependencies.execute!(parameters, execution);
        },
      });
      expect((await finishInstallation(vms)).setup.status).toBe("failed");
      expect(commands.find(([command]) => command === "build")).toContain(`CODEBUN_AUTOPILOT_BUILD=${process.pid}`);
      expect(commands.filter(([command]) => command === "rm")).toEqual([["rm", "--force", ours, abandoned]]);
      expect(commands).toContainEqual(removeRuntime);
    });
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test("installing again during a removal waits for it and then installs", async () => {
  await withFactory({}, async (vms) => {
    await finishInstallation(vms);
    const removal = vms.uninstall();
    expect(await vms.install({})).toEqual({ status: "installing", stage: "runtime" });
    expect((await removal).status).toBe("needsInstall");
    while ((await vms.setup()).status === "installing") await Bun.sleep(1);
    expect(await vms.setup()).toEqual({ status: "ready", isolation: "microVm" });
  });
});

test("requires shared-kernel consent without KVM and launches crun with explicit consent", async () => {
  await withFactory({ kvm: false }, async (vms, launches) => {
    expect(await vms.setup()).toEqual({ status: "needsSharedKernelConsent" });
    expect((await finishInstallation(vms)).setup.status).toBe("needsSharedKernelConsent");
    expect(launches).toEqual([]);
    expect((await finishInstallation(vms, true)).setup).toEqual({ status: "ready", isolation: "sharedKernel" });
    expect(launches[0]).toContain("/usr/bin/crun");
    expect(launches[0]).toContain("--memory=2048m");
    expect(launches[0]).toContain("--cpus=2");
  });
});

test("krun boot failures only fall back to the shared kernel after consent", async () => {
  await withFactory({ bootFails: true }, async (vms, launches) => {
    expect((await finishInstallation(vms)).setup.status).toBe("needsSharedKernelConsent");
    expect(launches).toHaveLength(2);
    expect((await finishInstallation(vms, true)).setup).toEqual({ status: "ready", isolation: "sharedKernel" });
    expect(launches).toHaveLength(5);
    expect(launches[4]).toContain("/usr/bin/crun");
  });
});

test("a single krun boot failure is tried again before offering less isolation", async () => {
  await withFactory({}, async (_vms, launches, _commands, dependencies) => {
    let boots = 0;
    const vms = createScreenVms({
      ...dependencies,
      spawnVm: (parameters, execution) => {
        const child = dependencies.spawnVm!(parameters, execution);
        return ++boots > 1 ? child : { ...child, exited: Promise.resolve(1), stdout: new ReadableStream({ start: (controller) => controller.close() }) };
      },
    });
    expect((await finishInstallation(vms)).setup).toEqual({ status: "ready", isolation: "microVm" });
    expect(launches).toHaveLength(2);
  });
});

test("the free memory is read at each start, before spawning", async () => {
  await withFactory({}, async (vms, launches, _commands, dependencies) => {
    await finishInstallation(vms);
    let availableMiB = 12000;
    const reopening = createScreenVms({ ...dependencies, readMemory: async () => ({ totalMiB: 16384, availableMiB }) });
    const running = await reopening.start(options());
    availableMiB = 4096;
    await expect(reopening.start(options())).rejects.toBeInstanceOf(ScreenVmMemoryError);
    expect(launches).toHaveLength(2);
    await running.stop();
  });
});

test("a VM that starts to stop while the memory is read frees its place for the new one", async () => {
  await withFactory({}, async (vms, _launches, _commands, dependencies) => {
    await finishInstallation(vms);
    let onRead = () => {};
    const reopening = createScreenVms({
      ...dependencies,
      readMemory: async () => { onRead(); return { totalMiB: 16384, availableMiB: 6144 }; },
    });
    const leaving = await reopening.start(options());
    onRead = () => void leaving.stop();
    const arriving = await reopening.start(options());
    expect(leaving.ended.aborted).toBe(true);
    await arriving.stop();
  });
});

test("each running VM keeps its memory limit reserved until it is removed", async () => {
  await withFactory({}, async (vms) => {
    await finishInstallation(vms);
    const running = [await vms.start(options()), await vms.start(options()), await vms.start(options())];
    await expect(vms.start(options())).rejects.toBeInstanceOf(ScreenVmMemoryError);
    await running[0]!.stop();
    const replacement = await vms.start(options());
    await Promise.all([...running.slice(1), replacement].map((vm) => vm.stop()));
  });
});

test("reuses the saved browser profile of the project", async () => {
  await withFactory({}, async (vms, launches, commands) => {
    await finishInstallation(vms);
    const vm = await vms.start({ ...options(), loginProfileId: "project" });
    await vm.stop();
    const creation = commands.find((command) => command[0] === "volume" && command[1] === "create")!;
    expect(creation).toContain("--ignore");
    expect(launches.at(-1)).toContain(`${creation.at(-1)}:/home/browser/profile:nosuid,nodev`);
  });
});

test("rejects incomplete image recipes and includes file content in the image tag", () => {
  expect(() => readRecipe({ Containerfile: "FROM scratch" })).toThrow("guest/Cargo.toml");
  expect(readRecipe({ ...files, "guest/src/main.rs": "fn main() { drop(0); }" }).tag).not.toBe(recipe.tag);
});

test("prepares a pinned downloaded wrapper after probing crun with LIBKRUN", async () => {
  await withFactory({ krun: false }, async (_vms, launches, _commands, dependencies) => {
    const downloads: string[] = [];
    const vms = createScreenVms({
      ...dependencies,
      architecture: "x64",
      findExecutable: (name) => name.endsWith("/krun") && existsSync(name) ? name : dependencies.findExecutable!(name),
      execute: async (parameters, execution) => {
        if (parameters[0] === "/usr/bin/crun")
          return commandReport(0, "crun version 1.28\n+LIBKRUN +SYSTEMD");
        if (parameters[0] === "rpm2cpio") return commandReport(0, parameters[1]);
        if (parameters[0] === "cpio") {
          const { mkdir, writeFile } = await import("node:fs/promises");
          const library = parameters.at(-1)?.includes("libkrunfw") ? "libkrunfw.so.5" : "libkrun.so.1";
          const directory = join(execution!.cwd!, "usr/lib64");
          await mkdir(directory, { recursive: true });
          await writeFile(join(directory, library), "fixture");
          return commandReport();
        }
        return dependencies.execute!(parameters, execution);
      },
      download: async (request) => {
        downloads.push(request.url);
        expect(request.sha256).toMatch(/^[a-f0-9]{64}$/);
        await Bun.write(request.destination, "fixture");
        return request.sha256!;
      },
    });
    expect(await vms.setup()).toMatchObject({ status: "needsInstall" });
    expect((await finishInstallation(vms)).setup).toEqual({ status: "ready", isolation: "microVm" });
    expect(downloads).toEqual([
      "https://kojipkgs.fedoraproject.org/packages/libkrun/1.19.8/1.fc43/x86_64/libkrun-1.19.8-1.fc43.x86_64.rpm",
      "https://kojipkgs.fedoraproject.org/packages/libkrunfw/5.6.2/1.fc43/x86_64/libkrunfw-5.6.2-1.fc43.x86_64.rpm",
    ]);
    const wrapper = launches[0][launches[0].indexOf("--runtime") + 1];
    expect(wrapper).toEndWith("/krun");
    expect(await readFile(wrapper, "utf8")).toContain("exec -a krun '/usr/bin/crun'");
    await vms.uninstall();
    expect(existsSync(wrapper)).toBeFalse();
  });
});

test.each(["rpm2cpio", "cpio"])("requires shared-kernel consent when %s is unavailable", async (missingExtractor) => {
  await withFactory({ krun: false }, async (_vms, launches, _commands, dependencies) => {
    const vms = createScreenVms({
      ...dependencies,
      architecture: "x64",
      findExecutable: (name) => name === missingExtractor ? null : dependencies.findExecutable!(name),
      execute: async (parameters, execution) => parameters[0] === "/usr/bin/crun"
        ? commandReport(0, "crun version 1.28\n+LIBKRUN +SYSTEMD")
        : dependencies.execute!(parameters, execution),
      download: async () => { throw new Error("Unexpected RPM download"); },
    });
    expect(await vms.setup()).toEqual({ status: "needsSharedKernelConsent" });
    expect((await finishInstallation(vms)).setup.status).toBe("needsSharedKernelConsent");
    expect(launches).toEqual([]);
    expect((await finishInstallation(vms, true)).setup).toEqual({ status: "ready", isolation: "sharedKernel" });
    expect(launches[0]).toContain("/usr/bin/crun");
  });
});

test("cancels the 45-minute build through the installation signal", async () => {
  await withFactory({}, async (_vms, launches, _commands, dependencies) => {
    const building = Promise.withResolvers<AbortSignal>();
    const vms = createScreenVms({
      ...dependencies,
      execute: async (parameters, execution) => {
        if (parameters[2] !== "build") return dependencies.execute!(parameters, execution);
        expect(execution?.timeoutMs).toBe(45 * 60_000);
        building.resolve(execution!.signal!);
        return new Promise(() => undefined);
      },
    });
    expect(await vms.install({})).toMatchObject({ status: "installing" });
    const buildSignal = await building.promise;
    expect(buildSignal.aborted).toBeFalse();
    expect(await vms.uninstall()).toEqual({ status: "needsInstall", isolation: "microVm" });
    expect(buildSignal.aborted).toBeTrue();
    expect(launches).toEqual([]);
  });
});

test("a failed uninstall keeps the feature usable and the next start removes the stuck VM first", async () => {
  await withFactory({}, async (_vms, launches, _commands, dependencies) => {
    let stuckContainer: string | undefined;
    let failures = 0;
    const vms = createScreenVms({
      ...dependencies,
      execute: async (parameters, execution) => {
        if (failures > 0 && stuckContainer && parameters.at(-1) === stuckContainer && parameters[2] !== "kill") {
          if (parameters[2] === "container") failures--;
          return commandReport(parameters[2] === "rm" ? 125 : 0, "", "removal failed");
        }
        return dependencies.execute!(parameters, execution);
      },
    });
    await finishInstallation(vms);
    await vms.start(options());
    const launch = launches.at(-1)!;
    stuckContainer = launch[launch.indexOf("--name") + 1];
    failures = 2;
    expect((await vms.uninstall()).status).toBe("failed");
    const launched = launches.length;
    await expect(vms.start(options())).rejects.toThrow("still exists");
    expect(launches).toHaveLength(launched);
    const replacement = await vms.start(options());
    expect(launches).toHaveLength(launched + 1);
    await replacement.stop();
  });
});

test("uninstall retries the removal of a VM retained after a failed stop", async () => {
  await withFactory({}, async (_vms, launches, _commands, dependencies) => {
    let failedContainer: string | undefined;
    let attempts = 0;
    const vms = createScreenVms({
      ...dependencies,
      execute: async (parameters, execution) => {
        if (failedContainer && parameters.at(-1) === failedContainer) {
          if (parameters[2] === "rm" && ++attempts === 1)
            return commandReport(125, "", "removal failed");
          if (parameters[2] === "container" && attempts === 1)
            return commandReport(0);
        }
        return dependencies.execute!(parameters, execution);
      },
    });
    expect((await finishInstallation(vms)).setup.status).toBe("ready");
    const vm = await vms.start(options());
    const launch = launches.at(-1)!;
    failedContainer = launch[launch.indexOf("--name") + 1];
    await expect(vm.stop()).rejects.toThrow("still exists");
    expect(await vms.uninstall()).toEqual({ status: "needsInstall", isolation: "microVm" });
    expect(attempts).toBe(2);
  });
});

test("forgetting the logins waits for the VM that is still stopping", async () => {
  await withFactory({}, async (_vms, launches, commands, dependencies) => {
    const removal = Promise.withResolvers<void>();
    let stoppingContainer: string | undefined;
    const vms = createScreenVms({
      ...dependencies,
      execute: async (parameters, execution) => {
        if (stoppingContainer && parameters[2] === "rm" && parameters.at(-1) === stoppingContainer) await removal.promise;
        return dependencies.execute!(parameters, execution);
      },
    });
    await finishInstallation(vms);
    const vm = await vms.start({ ...options(), loginProfileId: "project" });
    const launch = launches.at(-1)!;
    stoppingContainer = launch[launch.indexOf("--name") + 1];
    const listedBefore = commands.filter((command) => command.includes("volume") && command.includes("ls")).length;
    const stopping = vm.stop();
    const forgetting = vms.forgetLogins("project");
    await Bun.sleep(20);
    const listedWhileStopping = commands.filter((command) => command.includes("volume") && command.includes("ls")).length;
    removal.resolve();
    await Promise.all([stopping, forgetting]);
    const listedAfter = commands.filter((command) => command.includes("volume") && command.includes("ls")).length;
    expect(listedWhileStopping).toBe(listedBefore);
    expect(listedAfter).toBe(listedBefore + 1);
  });
});

test("an installation of an older recipe is outdated until it is removed", async () => {
  await withFactory({}, async (vms, _launches, _commands, dependencies) => {
    expect(await vms.findOutdatedInstallation()).toBeUndefined();
    await finishInstallation(vms);
    expect(await vms.findOutdatedInstallation()).toBeUndefined();
    const updated = createScreenVms({ ...dependencies, recipe: { ...files, "new-file": "new" } });
    expect(await updated.setup()).toEqual({ status: "needsInstall", isolation: "microVm" });
    expect(await updated.findOutdatedInstallation()).toEqual({ allowsSharedKernel: false });
    await vms.uninstall();
    expect(await updated.findOutdatedInstallation()).toBeUndefined();
  });
});
