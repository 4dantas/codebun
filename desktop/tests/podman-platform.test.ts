import { expect, test } from "bun:test";
import type { RunOptions, RunResult } from "../../src/adapters/process/process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPodmanPlatform,
  preparePrivateConnections,
} from "../src/host/execution/podman-platform";

const EXECUTABLE = "/test/bin/podman";
const CONNECTIONS_PATH = "/test/codebun/podman-connections.json";
const ROOTLESS_INFO = ["info", "--format", "{{.Host.Security.Rootless}}"];
const MACHINE_LIST = ["machine", "list", "--format", "json", "--all-providers"];
const CONNECTION_LIST = ["system", "connection", "list", "--format", "json"];
const MACHINE_INIT = [
  "machine",
  "init",
  "--rootful=false",
  "--update-connection=false",
  "codebun",
];
const MACHINE_START = [
  "machine",
  "start",
  "--update-connection=false",
  "codebun",
];
const MACHINE_INSPECT = [
  "machine",
  "inspect",
  "--format",
  "{{.Rootful}}",
  "codebun",
];
const MACHINE_TARGET = ["--connection", "codebun"];

const codebunMachine = {
  Name: "codebun",
  Running: true,
  Starting: false,
  VMType: "applehv",
  Port: 49152,
  RemoteUsername: "core",
  IdentityPath: "/test/identity",
};
const codebunConnection = {
  Name: "codebun",
  ReadWrite: true,
  URI: "ssh://core@127.0.0.1:49152/run/user/1000/podman/podman.sock",
  Identity: "/test/identity",
};

function response(stdout = "", fields: Partial<RunResult> = {}): RunResult {
  return {
    code: 0,
    stdout: Buffer.from(stdout),
    stderr: "",
    timedOut: false,
    truncated: false,
    ...fields,
  };
}

function simulatePlatform(
  platform: string,
  reply: (parameters: string[]) => RunResult = () => response(),
  executable: string | null = EXECUTABLE,
) {
  const calls: { parameters: string[]; options: RunOptions }[] = [];
  const adapter = createPodmanPlatform({
    platform,
    findExecutable: (name) => {
      return name === "podman" ? executable : null;
    },
    connectionsPath: CONNECTIONS_PATH,
    run: async ([program, ...parameters], options = {}) => {
      expect(program).toBe(executable!);
      calls.push({ parameters, options });
      return reply(parameters);
    },
  });
  return { ...adapter, calls };
}

function matches(parameters: string[], command: string[]) {
  return (
    parameters.length === command.length &&
    command.every((argument, index) => parameters[index] === argument)
  );
}

function simulateMachine(
  platform: string,
  state: {
    machines?: (typeof codebunMachine)[];
    connection?: typeof codebunConnection;
    runtime?: "krun" | "crun";
    rootless?: boolean;
    rootfulPreference?: boolean;
  } = {},
) {
  let machines = state.machines ?? [codebunMachine];
  const rootless = state.rootless ?? true;
  const runtime = state.runtime ?? "crun";
  return simulatePlatform(platform, (parameters) => {
    if (matches(parameters, MACHINE_LIST))
      return response(JSON.stringify(machines));
    if (matches(parameters, CONNECTION_LIST))
      return response(JSON.stringify([state.connection ?? codebunConnection]));
    if (matches(parameters, MACHINE_INIT)) {
      machines = [{ ...codebunMachine, Running: false }];
      return response();
    }
    if (matches(parameters, MACHINE_INSPECT))
      return response(String(state.rootfulPreference ?? false));
    if (matches(parameters, MACHINE_START)) {
      machines = [{ ...codebunMachine, Running: true }];
      return response();
    }
    expect(parameters.slice(0, MACHINE_TARGET.length)).toEqual(MACHINE_TARGET);
    if (parameters[2] !== "info") return response("executor output");
    const format = parameters[4];
    if (format === ROOTLESS_INFO[2]) return response(String(rootless));
    if (format === `${ROOTLESS_INFO[2]} {{.Host.OCIRuntime.Name}}`)
      return response(`${rootless} ${runtime}`);
    return response(
      String(
        rootless &&
          format?.startsWith(`{{if eq .Host.OCIRuntime.Name "${runtime}"}}`),
      ),
    );
  });
}

test.each(["linux", "win32", "darwin"])(
  "reports installation when Podman is missing on %s",
  async (platform) => {
    const adapter = simulatePlatform(platform, undefined, null);
    expect(await adapter.inspectPodmanPlatform()).toEqual({
      platform,
      status: "install",
    });
    expect(await adapter.preparePodmanPlatform()).toEqual({
      platform,
      status: "install",
    });
    expect(adapter.calls).toEqual([]);
  },
);

test("reports an unsupported host without querying Podman", async () => {
  const adapter = simulatePlatform("freebsd");
  expect(await adapter.inspectPodmanPlatform()).toEqual({
    platform: "freebsd",
    status: "unavailable",
  });
  expect(adapter.calls).toEqual([]);
});

test("finds the official macOS installation outside the desktop PATH", async () => {
  const installedPath = "/opt/podman/bin/podman";
  const lookups: string[] = [];
  const adapter = createPodmanPlatform({
    platform: "darwin",
    connectionsPath: CONNECTIONS_PATH,
    findExecutable: (name) => {
      lookups.push(name);
      return name === installedPath ? installedPath : null;
    },
    run: async (argv) => {
      expect(argv).toEqual([installedPath, ...MACHINE_LIST]);
      return response("[]");
    },
  });
  expect(await adapter.inspectPodmanPlatform()).toEqual({
    platform: "darwin",
    status: "machine",
  });
  expect(lookups).toEqual(["podman", installedPath]);
});

test("uses native rootless Podman on Linux with caller connection overrides removed", async () => {
  const adapter = simulatePlatform("linux", () => response("true\n"));
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "linux",
    status: "available",
  });
  const command = ["--runtime", "crun", ...ROOTLESS_INFO];
  const result = await adapter.runExecutorPodman(["podman", ...command], {
    env: {
      CONTAINER_HOST: "tcp://test.invalid",
      CONTAINER_CONNECTION: "other",
      KEEP_SETTING: "yes",
    },
  });
  expect(result.stdout.toString()).toBe("true\n");
  expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
    ["--remote=false", ...ROOTLESS_INFO],
    ["--remote=false", ...command],
  ]);
  expect(adapter.calls[1]?.options.env).toMatchObject({
    CONTAINER_HOST: undefined,
    CONTAINER_CONNECTION: undefined,
    KEEP_SETTING: "yes",
  });
});

test.each(["linux", "darwin", "win32"])(
  "attaches isolated %s logins to the executor and lets the host cancel them",
  (platform) => {
    const adapter = simulatePlatform(platform);
    const { command, environment } =
      adapter.loginTerminal("codebun-login-test");
    expect(command).toEqual([
      EXECUTABLE,
      ...(platform === "linux" ? ["--remote=false"] : MACHINE_TARGET),
      "start",
      "--attach",
      "--interactive",
      "--sig-proxy=false",
      "--detach-keys=",
      "codebun-login-test",
    ]);
    expect(environment.CONTAINER_HOST).toBeUndefined();
    expect(environment.CONTAINER_CONNECTION).toBeUndefined();
    expect(environment.PODMAN_CONNECTIONS_CONF).toBe(
      platform === "linux" ? undefined : CONNECTIONS_PATH,
    );
  },
);

test("blocks Linux operations when the engine is rootful", async () => {
  const adapter = simulatePlatform("linux", () => response("false"));
  expect(await adapter.inspectPodmanPlatform()).toEqual({
    platform: "linux",
    status: "unavailable",
  });
  expect(
    (await adapter.runExecutorPodman(["podman", "run", "test-image"])).code,
  ).toBe(125);
  expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
    ["--remote=false", ...ROOTLESS_INFO],
    ["--remote=false", ...ROOTLESS_INFO],
  ]);
});

test.each(["win32", "darwin"])(
  "inspects absent VM and provisions it once on %s",
  async (platform) => {
    const adapter = simulateMachine(platform, { machines: [] });
    expect(await adapter.inspectPodmanPlatform()).toEqual({
      platform,
      status: "machine",
    });
    expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
      MACHINE_LIST,
    ]);
    const first = adapter.preparePodmanPlatform();
    const second = adapter.preparePodmanPlatform();
    expect(first).toBe(second);
    expect(await first).toEqual({ platform, status: "available" });
    expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
      MACHINE_LIST,
      MACHINE_LIST,
      MACHINE_INIT,
      MACHINE_LIST,
      CONNECTION_LIST,
      MACHINE_INSPECT,
      MACHINE_START,
      MACHINE_LIST,
      CONNECTION_LIST,
      [...MACHINE_TARGET, ...ROOTLESS_INFO],
    ]);
    expect(
      adapter.calls.every(
        ({ options }) =>
          options.env?.PODMAN_CONNECTIONS_CONF === CONNECTIONS_PATH,
      ),
    ).toBe(true);
  },
);

test("starts a stopped dedicated VM with its provider and leaves an already active VM alone", async () => {
  const adapter = simulateMachine("win32", {
    machines: [{ ...codebunMachine, Running: false, VMType: "hyperv" }],
  });
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "win32",
    status: "available",
  });
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "win32",
    status: "available",
  });
  const changes = adapter.calls.filter(({ parameters }) =>
    ["init", "start"].includes(parameters[1]!),
  );
  expect(changes.map(({ parameters }) => parameters)).toEqual([MACHINE_START]);
  expect(changes[0]?.options.env?.CONTAINERS_MACHINE_PROVIDER).toBe("hyperv");
});

test.each(["Running", "Starting"] as const)(
  "reports conflict when another VM has %s set",
  async (state) => {
    const adapter = simulateMachine("darwin", {
      machines: [
        { ...codebunMachine, Name: "personal", Running: false, [state]: true },
      ],
    });
    expect(await adapter.preparePodmanPlatform()).toEqual({
      platform: "darwin",
      status: "conflict",
    });
    expect((await adapter.runExecutorPodman(["podman", "images"])).code).toBe(
      125,
    );
    expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
      MACHINE_LIST,
      MACHINE_LIST,
    ]);
  },
);

test("checks for a competing VM again before starting after initialization", async () => {
  let didInitialize = false;
  const adapter = simulatePlatform("win32", (parameters) => {
    if (matches(parameters, MACHINE_INIT)) {
      didInitialize = true;
      return response();
    }
    expect(parameters).toEqual(MACHINE_LIST);
    return response(
      JSON.stringify(
        didInitialize ? [{ ...codebunMachine, Name: "personal" }] : [],
      ),
    );
  });
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "win32",
    status: "conflict",
  });
  expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
    MACHINE_LIST,
    MACHINE_INIT,
    MACHINE_LIST,
  ]);
});

test.each([
  {
    ...codebunConnection,
    URI: "ssh://core@test.invalid:49152/run/user/1000/podman/podman.sock",
  },
  {
    ...codebunConnection,
    URI: "ssh://core@127.0.0.1:49153/run/user/1000/podman/podman.sock",
  },
  {
    ...codebunConnection,
    URI: "ssh://root@127.0.0.1:49152/run/podman/podman.sock",
  },
  { ...codebunConnection, Identity: "/test/different-identity" },
  { ...codebunConnection, ReadWrite: false },
])("rejects an unverified connection %#", async (connection) => {
  const adapter = simulateMachine("win32", { connection });
  expect(await adapter.inspectPodmanPlatform()).toEqual({
    platform: "win32",
    status: "conflict",
  });
  expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
    MACHINE_LIST,
    CONNECTION_LIST,
  ]);
});

test("does not start a dedicated VM configured as rootful", async () => {
  const adapter = simulateMachine("darwin", {
    machines: [{ ...codebunMachine, Running: false }],
    rootfulPreference: true,
  });
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "darwin",
    status: "unavailable",
  });
  expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
    MACHINE_LIST,
    CONNECTION_LIST,
    MACHINE_INSPECT,
  ]);
});

test("reports unavailable for invalid machine inventory without attempting to provision", async () => {
  const adapter = simulatePlatform("darwin", () =>
    response('[{"Name":"personal"}]'),
  );
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "darwin",
    status: "unavailable",
  });
  expect(adapter.calls.map(({ parameters }) => parameters)).toEqual([
    MACHINE_LIST,
  ]);
});

test("returns unavailable when startup fails and allows an explicit retry", async () => {
  let startAttempts = 0;
  const adapter = simulatePlatform("darwin", (parameters) => {
    if (matches(parameters, MACHINE_LIST))
      return response(
        JSON.stringify([{ ...codebunMachine, Running: startAttempts > 1 }]),
      );
    if (matches(parameters, CONNECTION_LIST))
      return response(JSON.stringify([codebunConnection]));
    if (matches(parameters, MACHINE_INSPECT)) return response("false");
    if (matches(parameters, MACHINE_START)) {
      startAttempts++;
      return startAttempts === 1 ? response("", { code: 125 }) : response();
    }
    expect(parameters).toEqual([...MACHINE_TARGET, ...ROOTLESS_INFO]);
    return response("true");
  });
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "darwin",
    status: "unavailable",
  });
  expect(startAttempts).toBe(1);
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "darwin",
    status: "available",
  });
  expect(startAttempts).toBe(2);
});

test("handles pre-6 Podman lifecycle flags using the private connections file", async () => {
  let isRunning = false;
  const adapter = simulatePlatform("darwin", (parameters) => {
    if (matches(parameters, MACHINE_LIST))
      return response("", {
        code: 125,
        stderr:
          "Error: unknown flag: --all-providers\nSee 'podman machine list --help'",
      });
    if (matches(parameters, MACHINE_LIST.slice(0, -1)))
      return response(
        JSON.stringify([{ ...codebunMachine, Running: isRunning }]),
      );
    if (matches(parameters, CONNECTION_LIST))
      return response(JSON.stringify([codebunConnection]));
    if (matches(parameters, MACHINE_INSPECT)) return response("false");
    if (matches(parameters, MACHINE_START))
      return response("", {
        code: 125,
        stderr:
          "Error: unknown flag: --update-connection\r\nSee 'podman machine start --help'",
      });
    if (matches(parameters, ["machine", "start", "codebun"])) {
      isRunning = true;
      return response();
    }
    expect(parameters).toEqual([...MACHINE_TARGET, ...ROOTLESS_INFO]);
    return response("true");
  });
  expect(await adapter.preparePodmanPlatform()).toEqual({
    platform: "darwin",
    status: "available",
  });
  expect(
    adapter.calls.some(({ options }) => options.keepDescendantsOnSuccess),
  ).toBe(true);
  expect(
    adapter.calls.every(
      ({ options }) =>
        options.env?.PODMAN_CONNECTIONS_CONF === CONNECTIONS_PATH,
    ),
  ).toBe(true);
});

test.each(["win32", "darwin"])(
  "passes build cwd and secret stdin to the explicit VM on %s",
  async (platform) => {
    const adapter = simulateMachine(platform);
    const build = ["build", "--tag", "codebun-test", "."];
    const cwd =
      platform === "win32" ? "C:\\CodeBun build" : "/test/CodeBun build";
    const controller = new AbortController();
    const onOutput = () => {};
    await adapter.runExecutorPodman(["podman", ...build], {
      cwd,
      timeoutMs: 30_000,
      signal: controller.signal,
      onOutput,
    });
    expect(adapter.calls.at(-1)).toMatchObject({
      parameters: [...MACHINE_TARGET, ...build],
      options: { cwd, timeoutMs: 30_000, signal: controller.signal, onOutput },
    });

    const secret = ["secret", "create", "test-secret", "-"];
    const input = Buffer.from("fixture");
    const secretResult = await adapter.runExecutorPodman(
      ["podman", ...secret],
      {
        input,
        env: {
          container_host: "tcp://test.invalid",
          PODMAN_CONNECTIONS_CONF: "/test/other.json",
        },
      },
    );
    expect(secretResult.stdout.toString()).toBe("executor output");
    expect(adapter.calls.at(-1)).toMatchObject({
      parameters: [...MACHINE_TARGET, ...secret],
      options: {
        input,
        env: {
          container_host: undefined,
          PODMAN_CONNECTIONS_CONF: CONNECTIONS_PATH,
        },
      },
    });
    expect(
      adapter.calls
        .slice(0, -1)
        .every(({ options }) => options.input === undefined),
    ).toBe(true);
  },
);

test.each(["krun", "crun"] as const)(
  "only advertises and runs with verified VM runtime %s",
  async (runtime) => {
    const adapter = simulateMachine("darwin", { runtime });
    const otherRuntime = runtime === "crun" ? "krun" : "crun";
    for (const requested of [runtime, otherRuntime]) {
      const probed = await adapter.runExecutorPodman([
        "podman",
        "--runtime",
        requested,
        ...ROOTLESS_INFO,
      ]);
      expect(probed.stdout.toString()).toBe(String(requested === runtime));
    }

    const flags = [
      "--read-only",
      "--interactive",
      "--timeout=60",
      "test-image",
    ];
    const finished = await adapter.runExecutorPodman(
      [
        "podman",
        "run",
        `--runtime=${runtime}`,
        "--env-host=false",
        "--default-mounts-file=/dev/null",
        ...flags,
      ],
      {
        input: "test job",
      },
    );
    expect(finished.stdout.toString()).toBe("executor output");
    expect(adapter.calls.at(-1)).toMatchObject({
      parameters: [...MACHINE_TARGET, "run", ...flags],
      options: { input: "test job" },
    });
    expect(
      (
        await adapter.runExecutorPodman([
          "podman",
          "run",
          `--runtime=${otherRuntime}`,
          ...flags,
        ])
      ).code,
    ).toBe(125);
    expect(adapter.calls.at(-1)?.parameters[2]).toBe("info");
  },
);

test("does not forward secrets or start a VM if the backend is rootful", async () => {
  const adapter = simulateMachine("win32", { rootless: false });
  expect(await adapter.inspectPodmanPlatform()).toEqual({
    platform: "win32",
    status: "unavailable",
  });
  expect(
    (
      await adapter.runExecutorPodman(
        ["podman", "secret", "create", "fixture", "-"],
        { input: "fixture" },
      )
    ).code,
  ).toBe(125);
  expect(
    adapter.calls.every(({ options }) => options.input === undefined),
  ).toBe(true);
  expect(adapter.calls.at(-1)?.parameters).toEqual([
    ...MACHINE_TARGET,
    ...ROOTLESS_INFO,
  ]);
});

test("rejects an aborted executor request before invoking Podman", async () => {
  const adapter = simulateMachine("win32");
  const signal = AbortSignal.abort(new Error("cancelled test request"));
  await expect(
    adapter.runExecutorPodman(["podman", "run", "test-image"], { signal }),
  ).rejects.toThrow("cancelled test request");
  expect(adapter.calls).toEqual([]);
});

test("resumes a stopped managed VM without installing a missing machine during a job", async () => {
  const absent = simulateMachine("darwin", { machines: [] });
  expect((await absent.resumePodmanMachine()).status).toBe("machine");
  expect(absent.calls.map(({ parameters }) => parameters)).toEqual([
    MACHINE_LIST,
  ]);
  const stopped = simulateMachine("win32", {
    machines: [{ ...codebunMachine, Running: false }],
  });
  expect((await stopped.resumePodmanMachine()).status).toBe("available");
  expect(
    stopped.calls.some(({ parameters }) => matches(parameters, MACHINE_START)),
  ).toBe(true);
});

test("backs up the private connection store when a deleted VM needs to be recreated", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-private-"));
  try {
    const path = join(directory, "podman-connections.json");
    await preparePrivateConnections(path);
    await writeFile(path, "stale");
    await preparePrivateConnections(path);
    const [backup] = await readdir(directory);
    expect(backup).toEndWith(".bak");
    expect(await readFile(join(directory, backup!), "utf8")).toBe("stale");
    expect(await Bun.file(path).exists()).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
