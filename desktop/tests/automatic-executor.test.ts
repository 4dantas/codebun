import { t } from "../../src/i18n/core";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  ExecutorContext,
  AutomaticExecutorRequest,
} from "../src/contracts/local-executor";
import { stageJobCredential } from "../src/host/execution/executor-credentials";
import {
  backUpInvalidExecutor,
  prepareLocalExecutor,
} from "../src/host/execution/automatic-executor";
import { inspectLocalExecutor } from "../src/host/execution/local-executor";
import {
  CONFIG_FILE,
  readExecutorConfig,
  runConfiguredJob,
  validateExecutorConfig,
} from "../src/host/execution/podman";
import { podmanInstaller } from "../src/host/execution/podman-install";
import type { run } from "../../src/adapters/process/process";

const directories: string[] = [];
const image = "sha256:" + "a".repeat(64);
const limits = { cpu: 2, memoryMiB: 1024, diskGiB: 1 };
const initialContext: ExecutorContext = {
  engine: "codex",
  projectId: "project",
  conversationId: "session",
  internet: true,
  credentials: true,
  lan: false,
};

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function sandbox() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-automatic-"));
  directories.push(directory);
  const commands: string[][] = [];
  const secrets = new Set<string>();
  const tests: Parameters<typeof runConfiguredJob>[0][] = [];
  const context = { ...initialContext };
  const execute: typeof run = async (argv, options) => {
    commands.push(argv);
    const name = argv[3]!;
    if (argv[2] === "create") {
      expect(argv[4]).toBe("-");
      expect(options?.input).toBe("test-key");
      secrets.add(name);
    } else if (argv[2] === "rm") secrets.delete(name);
    else throw new Error("Unexpected command");
    return {
      stdout: Buffer.alloc(0),
      stderr: "",
      code: 0,
      truncated: false,
      timedOut: false,
    };
  };
  const services = {
    vault: {
      read: async (name: string) => (secrets.has(name) ? "test-key" : null),
      write: async (name: string, apiKey: string) => {
        expect(apiKey).toBe("test-key");
        secrets.add(name);
      },
      remove: async (name: string) => secrets.delete(name),
    },
    platform: async () => ({ status: "available" as const, platform: "linux" }),
    image: async () => image,
    execute,
    query: async (argv: string[]) => {
      if (argv[0] === "--runtime") return [String(argv[1] === "crun")];
      if (argv[0] === "image" && argv[2] === image) return [];
      if (argv[0] === "secret" && secrets.has(argv[2]!)) return [];
      return undefined;
    },
    test: async (job: Parameters<typeof runConfiguredJob>[0]) => {
      tests.push(job);
      return { text: "codebun-ready" };
    },
  };
  const prepare = (options: Partial<AutomaticExecutorRequest> = {}) =>
    prepareLocalExecutor(
      {
        request: { context: { ...context }, ...options },
        limits,
        currentContext: () => ({ ...context }),
      },
      directory,
      services,
    );
  return {
    directory,
    commands,
    secrets,
    services,
    prepare,
    tests,
    context,
    path: join(directory, CONFIG_FILE),
  };
}

test("requires consent before the Linux shared kernel and tests without a project or key", async () => {
  const { directory, path, prepare, commands, tests, services } =
    await sandbox();
  expect((await prepare()).status).toBe("sharedKernel");
  expect(tests).toHaveLength(0);
  const { ticket, status } = await prepare({ allowSharedKernel: true });
  expect(status).toBe("apiKey");
  expect(tests).toEqual([
    {
      engine: "codex",
      healthCheck: true,
      prompt: "",
      files: {},
      readOnly: true,
      limits: { ...limits, internet: true, lan: false, credentials: false },
    },
  ]);
  expect(await Bun.file(path).exists()).toBe(false);
  const report = await prepare({ ticket, apiKey: "test-key" });
  expect(report.status).toBe("ready");
  const config = await readExecutorConfig(directory);
  expect(config.runtime).toBe("crun");
  expect(config.managed).toEqual(["codex"]);
  expect(config.images.codex).toBe(image);
  expect(config.secrets.codex).toStartWith("codebun-managed-codex-");
  expect(
    JSON.stringify([commands, report, await readFile(path, "utf8")]),
  ).not.toContain("test-key");
  expect(
    (
      await inspectLocalExecutor(
        initialContext,
        directory,
        services.query,
        services.vault,
      )
    ).status,
  ).toBe("ready");
  expect((await prepare({ ticket, apiKey: "test-key" })).status).toBe(
    "changed",
  );
  expect(commands).toHaveLength(0);
});

test("requires both permissions and rejects unsupported agents, stale scope, bad keys and failed probes", async () => {
  const { context, prepare, path, services, commands } = await sandbox();
  context.credentials = false;
  expect((await prepare()).status).toBe("permissions");
  context.credentials = true;
  context.internet = false;
  expect((await prepare()).status).toBe("permissions");
  context.internet = true;
  context.engine = "third-party";
  expect((await prepare()).status).toBe("changed");
  context.engine = "codex";
  const { ticket } = await prepare({ allowSharedKernel: true });
  expect((await prepare({ ticket, apiKey: "wrong\ninput" })).status).toBe(
    "keyFailed",
  );
  context.projectId = "another";
  await expect(prepare({ ticket, apiKey: "test-key" })).rejects.toThrow(
    t("execution.settingsChanged"),
  );
  services.test = async () => ({ text: "unexpected" });
  expect((await prepare({ allowSharedKernel: true })).status).toBe(
    "testFailed",
  );
  expect(commands).toHaveLength(0);
  expect(await Bun.file(path).exists()).toBe(false);
});

test("keeps manual resources and changes only the managed engine when rotating or updating", async () => {
  const { prepare, directory, path, secrets, context } = await sandbox();
  const manual = {
    runtime: "crun",
    images: { claude: "localhost/custom:1" },
    lanNetwork: "restricted",
    secrets: { claude: "admin" },
  };
  await writeFile(path, JSON.stringify(manual));
  const first = await prepare();
  expect(
    (await prepare({ ticket: first.ticket, apiKey: "test-key" })).status,
  ).toBe("ready");
  const previous = await readExecutorConfig(directory);
  expect(previous).toMatchObject(manual);
  expect((await prepare()).status).toBe("ready");
  const change = await prepare({ replaceKey: true });
  expect(
    (await prepare({ ticket: change.ticket, apiKey: "test-key" })).status,
  ).toBe("ready");
  const next = await readExecutorConfig(directory);
  expect(next).toMatchObject(manual);
  expect(next.secrets.codex).not.toBe(previous.secrets.codex);
  expect([...secrets]).toEqual([next.secrets.codex!]);
  context.engine = "claude";
  expect((await prepare()).status).toBe("changed");
  expect(await readExecutorConfig(directory)).toEqual(next);
});

test("discards the staged secret after a concurrent write without replacing the file", async () => {
  const { path, services, prepare, secrets } = await sandbox();
  const { ticket } = await prepare({ allowSharedKernel: true });
  const previous = services.vault.write;
  services.vault.write = async (name, key) => {
    await writeFile(path, "another configuration");
    return previous(name, key);
  };
  expect((await prepare({ ticket, apiKey: "test-key" })).status).toBe(
    "changed",
  );
  expect(secrets.size).toBe(0);
  expect(await readFile(path, "utf8")).toBe("another configuration");
  expect((await prepare()).status).toBe("invalid");
});

test("managed jobs reject disabled permissions and mutable image references", async () => {
  const config = {
    runtime: "crun" as const,
    images: { codex: image },
    secrets: { codex: "codebun-managed-codex-key" },
    managed: ["codex"],
  };
  expect(() =>
    validateExecutorConfig({ ...config, images: { codex: "latest" } }, "test"),
  ).toThrow("managed");
  for (const denied of ["credentials", "internet"]) {
    const policy = {
      ...limits,
      credentials: true,
      internet: true,
      lan: true,
      [denied]: false,
    };
    await expect(
      runConfiguredJob(
        {
          limits: policy,
          prompt: "",
          engine: "codex",
          files: {},
          readOnly: true,
        },
        config,
        new AbortController().signal,
      ),
    ).rejects.toThrow("negadas");
  }
});

test("installation uses fixed system packages and offers a guide when no package manager is available", () => {
  expect(podmanInstaller("linux", () => true)?.argv).toEqual([
    "/usr/bin/pkexec",
    "/usr/bin/apt-get",
    "-y",
    "install",
    "podman",
    "crun",
  ]);
  expect(
    podmanInstaller("linux", (path) => !String(path).includes("apt"))?.name,
  ).toBe("dnf");
  expect(podmanInstaller("darwin", () => true)?.argv).toEqual([
    "/opt/homebrew/bin/brew",
    "install",
    "podman",
  ]);
  expect(podmanInstaller("win32", () => true, "/user")?.argv).toContain(
    "RedHat.Podman",
  );
  for (const platform of ["win32", "darwin", "linux"])
    expect(podmanInstaller(platform, () => false)).toBeUndefined();
});

test("job credentials use only stdin and are removed even on cancellation", async () => {
  const { services, commands, secrets } = await sandbox();
  secrets.add("vault-reference");
  const controller = new AbortController();
  const staged = await stageJobCredential(
    "vault-reference",
    services.execute,
    controller.signal,
    services.vault,
  );
  expect(secrets.has(staged.name)).toBe(true);
  await staged.remove();
  expect([...secrets]).toEqual(["vault-reference"]);
  const cancel: typeof run = async (argv, options) => {
    const created = await services.execute(argv, options);
    controller.abort();
    return created;
  };
  await expect(
    stageJobCredential(
      "vault-reference",
      cancel,
      controller.signal,
      services.vault,
    ),
  ).rejects.toThrow();
  expect([...secrets]).toEqual(["vault-reference"]);
  expect(JSON.stringify(commands)).not.toContain("test-key");
});

test("updates only after a successful probe and can restore the previous verified image", async () => {
  const { directory, services, prepare } = await sandbox();
  const first = await prepare({ allowSharedKernel: true });
  await prepare({ ticket: first.ticket, apiKey: "test-key" });
  const current = await readExecutorConfig(directory);
  const replacement = "sha256:" + "b".repeat(64);
  services.image = async () => replacement;
  services.test = async () => ({ text: "failed" });
  expect((await prepare()).status).toBe("testFailed");
  expect(await readExecutorConfig(directory)).toEqual(current);
  services.test = async () => ({ text: "codebun-ready" });
  expect((await prepare()).canRestore).toBe(true);
  expect((await readExecutorConfig(directory)).images.codex).toBe(replacement);
  expect((await prepare({ restoreImage: true })).status).toBe("ready");
  expect((await readExecutorConfig(directory)).images.codex).toBe(image);
});

test("a locked vault leaves the file untouched without a plaintext fallback", async () => {
  const { path, services, prepare } = await sandbox();
  const { ticket } = await prepare({ allowSharedKernel: true });
  services.vault.write = async () => {
    throw new Error("locked");
  };
  const report = await prepare({ ticket, apiKey: "test-key" });
  expect(report.status).toBe("keyFailed");
  expect(await Bun.file(path).exists()).toBe(false);
  expect(JSON.stringify(report)).not.toContain("test-key");
});

test("repair requires an invalid regular file and keeps the original bytes in a backup", async () => {
  const { path, directory, context } = await sandbox();
  const backup = () => backUpInvalidExecutor(() => context, context, directory);
  await writeFile(path, '{"images":{}}');
  await expect(backup()).rejects.toThrow("Valid executor");
  expect(await readFile(path, "utf8")).toEqual('{"images":{}}');
  await writeFile(path, "invalid");
  await backup();
  const [filename] = await readdir(directory);
  expect(filename).toEndWith(".bak");
  expect(await readFile(join(directory, filename!), "utf8")).toBe("invalid");
});
