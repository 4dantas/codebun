import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fixture, until } from "../../tests/helpers";
import { Store } from "../../src/adapters/storage/store";
import { FeatureServices } from "../src/features/kernel/services";
import type { HostContext, FeatureService } from "../src/features/api/host";
import type { HostFeature } from "../src/features/registry.host";
import testService from "../src/features/tests/host";

const manifest = (id: string) => ({ id, name: { en: id, pt: id } });
function kernel(
  harness: Awaited<ReturnType<typeof fixture>>,
  plugins: HostFeature[],
) {
  const store = new Store(join(harness.directory, "state/db"));
  const core = Object.assign(new EventEmitter(), {
    store,
    conversation: {
      id: "fixture",
      workspace: {
        id: "workspace",
        activeRootId: "root",
        folders: [
          { id: "root", name: "repo", path: harness.repo, available: true },
        ],
      },
    },
    tasks: [],
  });
  const starts: unknown[] = [];
  const services = new FeatureServices(plugins, {
    report: (_operation, error) => console.error(error),
    session: () => ({
      current: () =>
        core.conversation as ReturnType<HostContext["conversation"]["current"]>,
      messages: (limit) => store.transcript(core.conversation.id, limit),
      tasks: () => core.tasks,
      onChange: (listener) => {
        core.on("change", listener);
        return () => {
          core.off("change", listener);
        };
      },
    }),
    preferences: () => store,
    metrics: async () => {
      throw new Error("unused");
    },
    rtkSavings: async () => {
      throw new Error("unused");
    },
    readOnlyTurn: async () => {
      throw new Error("unused");
    },
    worktreeTasks: (path) => store.tasksInWorktree(path),
    inside: (path) => {
      const target = resolve(path);
      if (target !== harness.repo && !target.startsWith(harness.repo + sep))
        throw new Error("outside workspace");
      return target;
    },
    locale: () => "en",
    toast: () => {},
    emit: () => {},
    work: {
      background: async (input) => {
        starts.push(input);
        return { id: "background" };
      },
    },
  });
  return {
    store,
    core,
    services,
    starts,
    done: async () => {
      await services.reset();
      store.close();
    },
  };
}

test("a delayed first-party service cannot execute a request after disable", async () => {
  const harness = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await writeFile(
    join(harness.repo, "package.json"),
    JSON.stringify({
      packageManager: "bun@1.4.3",
      scripts: { test: "bun benign.js" },
    }),
  );
  await writeFile(
    join(harness.repo, "benign.js"),
    "await Bun.write('ran-after-disable.txt', 'yes');",
  );
  const pluginKernel = kernel(harness, [
    {
      manifest: manifest("tests"),
      service: async () => {
        await gate;
        return { default: testService };
      },
    },
  ]);
  try {
    const pending = pluginKernel.services
      .call("tests", "run", { mode: "all" })
      .then(
        () => "ran",
        () => "closed",
      );
    pluginKernel.services.setEnabled("tests", false);
    release();
    expect(await pending).toBe("closed");
    expect(existsSync(join(harness.repo, "ran-after-disable.txt"))).toBe(false);
  } finally {
    release();
    await pluginKernel.done();
    await harness.cleanup();
  }
});

test("reset closes a factory's context before its async continuation can register resources", async () => {
  const harness = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  let context!: HostContext;
  let disposed = 0;
  const make: FeatureService<any> = async (c) => {
    context = c;
    c.conversation.onChange(() => {});
    entered();
    await gate;
    try {
      c.conversation.onChange(() => {});
    } catch {}
    return {
      handlers: { ping: () => true },
      dispose: () => {
        disposed++;
      },
    };
  };
  const pluginKernel = kernel(harness, [
    { manifest: manifest("probe"), service: async () => ({ default: make }) },
  ]);
  try {
    const pending = pluginKernel.services.call("probe", "ping", undefined).then(
      () => "ran",
      () => "closed",
    );
    await ready;
    const reset = pluginKernel.services.reset();
    release();
    await reset;
    expect(await pending).toBe("closed");
    expect(pluginKernel.core.listenerCount("change")).toBe(0);
    expect(disposed).toBe(1);
    expect(() => context.setPreference("late", "write")).toThrow();
    expect(() => context.emit("late", undefined)).toThrow();
  } finally {
    release();
    await pluginKernel.done();
    await harness.cleanup();
  }
});

test("a persisted disable in another window disposes cached services and rejects requests", async () => {
  const harness = await fixture();
  let disposed = 0;
  const probePlugin: HostFeature = {
    manifest: manifest("probe"),
    service: async () => ({
      default: () => ({
        handlers: { ping: () => true },
        dispose: () => {
          disposed++;
        },
      }),
    }),
  };
  const firstKernel = kernel(harness, [probePlugin]);
  const secondKernel = kernel(harness, [probePlugin]);
  try {
    await firstKernel.services.call("probe", "ping", undefined);
    secondKernel.services.setEnabled("probe", false);
    await until(() => disposed === 1);
    expect(firstKernel.services.map().probe).toBe(false);
    await expect(
      firstKernel.services.call("probe", "ping", undefined),
    ).rejects.toThrow();
  } finally {
    await firstKernel.done();
    await secondKernel.done();
    await harness.cleanup();
  }
});

test("another process's persisted disable closes a live service without a request or polling", async () => {
  const harness = await fixture();
  let disposed = 0;
  const pluginKernel = kernel(harness, [
    {
      manifest: manifest("probe"),
      service: async () => ({
        default: (c) => {
          c.hold();
          return {
            handlers: { ping: () => true },
            dispose: () => {
              disposed++;
            },
          };
        },
      }),
    },
  ]);
  try {
    await pluginKernel.services.call("probe", "ping", undefined);
    const worker = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { Store } from ${JSON.stringify(join(import.meta.dir, "../../src/adapters/storage/store.ts"))}; const store = new Store(process.argv[1]); store.setPreference('feature:probe', '0'); store.close();`,
        pluginKernel.store.path,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await worker.exited).toBe(0);
    await until(() => disposed === 1);
    expect(pluginKernel.services.map().probe).toBe(false);
  } finally {
    await pluginKernel.done();
    await harness.cleanup();
  }
});

for (const mode of ["disable", "reset", "timeout", "spawn"] as const) {
  test(`${mode} terminates subprocess descendants, including ones ignoring SIGTERM`, async () => {
    const harness = await fixture();
    const pidPath = join(harness.repo, "child.pid");
    const marker = join(harness.repo, "survived.txt");
    await writeFile(
      join(harness.repo, "child.js"),
      "process.on('SIGTERM', () => {}); await Bun.write('child.pid', String(process.pid)); await Bun.sleep(350); await Bun.write('survived.txt', 'yes');",
    );
    await writeFile(
      join(harness.repo, "parent.js"),
      "Bun.spawn([process.execPath, 'child.js'], {stdio:['ignore','ignore','ignore']}); await Bun.sleep(2000);",
    );
    let stop!: () => void;
    const pluginKernel = kernel(harness, [
      {
        manifest: manifest("probe"),
        service: async () => ({
          default: (c) => ({
            handlers: {
              run: () => {
                if (mode === "spawn") {
                  const child = c.spawn([process.execPath, "parent.js"]);
                  stop = () => child.kill();
                  return;
                }
                return c.exec([process.execPath, "parent.js"], {
                  timeoutMs: mode === "timeout" ? 200 : 3000,
                });
              },
            },
          }),
        }),
      },
    ]);
    let pid: number | undefined;
    try {
      const pending = pluginKernel.services.call("probe", "run", undefined);
      await until(() => existsSync(pidPath));
      pid = Number(await readFile(pidPath, "utf8"));
      if (mode === "disable") pluginKernel.services.setEnabled("probe", false);
      if (mode === "reset") await pluginKernel.services.reset();
      if (mode === "spawn") stop();
      await pending;
      await Bun.sleep(450);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (pid)
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      await pluginKernel.done();
      await harness.cleanup();
    }
  });
}

test("exec, spawn and watch refuse directories symlinked outside the workspace", async () => {
  const harness = await fixture();
  const outside = join(harness.directory, "outside");
  await mkdir(outside);
  await symlink(outside, join(harness.repo, "link"));
  const pluginKernel = kernel(harness, [
    {
      manifest: manifest("probe"),
      service: async () => ({
        default: (c) => ({
          handlers: {
            exec: () =>
              c.exec([process.execPath, "-e", "console.log(process.cwd())"], {
                cwd: "link",
              }),
            spawn: () => {
              c.spawn([process.execPath, "-e", ""], { cwd: "link" });
            },
            watch: () => {
              c.watch("link", () => {});
            },
          },
        }),
      }),
    },
  ]);
  try {
    for (const name of ["exec", "spawn", "watch"])
      await expect(
        pluginKernel.services.call("probe", name, undefined),
      ).rejects.toThrow();
  } finally {
    await pluginKernel.done();
    await harness.cleanup();
  }
});
