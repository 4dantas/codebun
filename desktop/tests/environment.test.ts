import { t } from "../../src/i18n/core";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnvironmentSetupRequest } from "../src/contracts/local-executor";
import {
  inspectEnvironment,
  installEnvironment,
} from "../src/host/execution/environment";
import { connectEnvironmentAccount } from "../src/host/execution/environment-login";
import type { ExecutorServices } from "../src/host/execution/automatic-executor";
import {
  CONFIG_FILE,
  buildRunArguments,
  readExecutorConfig,
  runConfiguredJob,
  validateExecutorConfig,
} from "../src/host/execution/podman";
import { configurationRevision } from "../src/host/execution/local-executor";

const directories: string[] = [];
const limits = { cpu: 1, memoryMiB: 1024, diskGiB: 2 };
const image = "sha256:" + "a".repeat(64);
const update = "sha256:" + "b".repeat(64);

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function environmentFixture() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-environment-"));
  directories.push(directory);
  const context = {
    projectId: "test",
    conversationId: "chat",
    credentials: false,
    internet: true,
    lan: false,
    ...limits,
  };
  const builds: string[][] = [];
  const checked: string[] = [];
  const services: ExecutorServices = {
    platform: async () => ({
      platform: "linux",
      architecture: "x64",
      status: "available",
    }),
    query: async ([operation, name]) =>
      operation === "--runtime" ? [String(name === "crun")] : [],
    image: async (agents) => {
      builds.push(agents);
      return image;
    },
    test: async (job, config) => {
      expect(job).toMatchObject({
        healthCheck: true,
        files: {},
        prompt: "",
        readOnly: true,
        limits: { ...limits, credentials: false, internet: true, lan: false },
      });
      expect(config.managed).toContain(job.engine);
      checked.push(job.engine);
      return { text: "codebun-ready" };
    },
    vault: {
      read: async () => "saved-key",
      write: async () => {
        throw Error("Unexpected key");
      },
      remove: async () => false,
    },
  };
  const currentContext = () => ({ ...context });
  const inspect = () => inspectEnvironment(limits, directory, services);
  const install = (
    engines: string[],
    options: Partial<EnvironmentSetupRequest> = {},
  ) =>
    installEnvironment(
      {
        currentContext,
        limits,
        request: {
          context: currentContext(),
          engines,
          allowSharedKernel: true,
          ...options,
        },
      },
      directory,
      services,
    );
  return {
    directory,
    context,
    currentContext,
    services,
    checked,
    builds,
    inspect,
    install,
    path: join(directory, CONFIG_FILE),
  };
}

test("installs only the selected CLIs in one environment without granting credential access", async () => {
  const { install, builds, checked, directory, inspect, context } =
    await environmentFixture();
  expect(await inspect()).toMatchObject({
    status: "missing",
    agents: ["codex", "claude", "opencode"],
    installed: [],
    requiresSharedKernel: true,
  });
  for (const selection of [
    [],
    ["bad"],
    ["codex", "codex"],
    ["claude", "unsupported"],
  ])
    expect((await install(selection)).status).toBe("changed");
  expect((await install(["codex"], { allowSharedKernel: false })).status).toBe(
    "sharedKernel",
  );
  context.internet = false;
  expect((await install(["codex"])).status).toBe("permissions");
  context.internet = true;
  expect((await install(["claude", "codex"])).status).toBe("ready");
  expect(builds).toEqual([["codex", "claude"]]);
  expect(checked).toEqual(["codex", "claude"]);
  const configured = await readExecutorConfig(directory);
  expect(configured.images).toEqual({ codex: image, claude: image });
  expect(configured.secrets).toEqual({});
  expect(configured.accounts).toEqual({});
  expect(await inspect()).toMatchObject({
    status: "ready",
    installed: checked,
    accounts: [],
    keys: [],
  });
  for (const engine of ["codex", "opencode"]) {
    const job = {
      engine,
      readOnly: true,
      files: {},
      prompt: "private",
      limits: { ...context, credentials: true },
    };
    await expect(
      runConfiguredJob(job, configured, new AbortController().signal),
    ).rejects.toThrow(
      engine === "codex" ? "credenciais negadas" : "nenhuma imagem",
    );
  }
});

test("an environment built by another version of the executor asks for an update", async () => {
  const { install, services, inspect } = await environmentFixture();
  expect((await install(["codex"])).status).toBe("ready");
  expect(await inspect()).toMatchObject({
    status: "ready",
    requiresUpdate: false,
  });
  services.query = async ([operation, , name]) =>
    operation === "--runtime" ||
    !name?.startsWith("localhost/codebun-environment:")
      ? ["true"]
      : undefined;
  expect(await inspect()).toMatchObject({
    status: "missing",
    requiresUpdate: true,
  });
});

test("a failed second check and a concurrent update cannot replace a working installation", async () => {
  const { install, services, path, context } = await environmentFixture();
  const { revision } = await install(["codex"]);
  const previous = await readFile(path, "utf8");
  services.test = async (job) => ({
    text: job.engine === "claude" ? "error" : "codebun-ready",
  });
  expect(await install(["codex", "claude"], { revision })).toMatchObject({
    status: "testFailed",
    failedEngine: "claude",
  });
  expect((await install(["opencode"])).status).toBe("changed");
  services.test = async () => {
    context.conversationId = "another";
    return { text: "codebun-ready" };
  };
  await expect(install(["opencode"], { revision })).rejects.toThrow(
    t("execution.settingsChanged"),
  );
  expect(await readFile(path, "utf8")).toBe(previous);
});

test("consolidates old per-agent images, preserves manual resources and restores a shared image atomically", async () => {
  const { install, services, inspect, directory, path } =
    await environmentFixture();
  const manual = { claude: "localhost/custom:1" };
  const secrets = {
    codex: "codebun-managed-codex-key",
    opencode: "codebun-managed-opencode-key",
    claude: "admin",
  };
  await writeFile(
    path,
    JSON.stringify({
      runtime: "crun",
      images: { ...manual, codex: image, opencode: update },
      managed: ["codex", "opencode"],
      secrets,
      lanNetwork: "private-lan",
    }),
  );
  const before = await inspect();
  expect(before).toMatchObject({
    requiresUpdate: true,
    agents: ["codex", "opencode"],
    keys: ["codex", "opencode"],
  });
  expect(
    (await install(["claude"], { revision: before.revision })).status,
  ).toBe("changed");
  const engines = ["codex", "opencode"];
  const first = await install(engines, { revision: before.revision });
  expect(first.status).toBe("ready");
  expect(await readExecutorConfig(directory)).toMatchObject({
    images: { ...manual, codex: image, opencode: image },
    secrets,
    lanNetwork: "private-lan",
  });
  services.image = async () => update;
  const second = await install(engines, { revision: first.revision });
  expect((await inspect()).canRestore).toBe(true);
  expect(
    (
      await install(["codex"], {
        revision: second.revision,
        restoreImage: true,
      })
    ).status,
  ).toBe("buildFailed");
  const restored = await install(engines, {
    revision: second.revision,
    restoreImage: true,
  });
  expect((await readExecutorConfig(directory)).images).toEqual({
    ...manual,
    codex: image,
    opencode: image,
  });
  expect(
    (await install(["opencode"], { revision: restored.revision })).status,
  ).toBe("ready");
  const reduced = await readExecutorConfig(directory);
  expect(reduced.images).toEqual({ ...manual, opencode: update });
  expect(reduced.managed).toEqual(["opencode"]);
  expect(reduced.secrets).toEqual(secrets);
  expect((await inspect()).agents).toContain("codex");
});

test("interactive login commits only the isolated volume of an installed agent on success", async () => {
  const { install, directory, context, currentContext, inspect, path } =
    await environmentFixture();
  await install(["codex", "claude"]);
  const before = await readFile(path, "utf8");
  const kept: boolean[] = [];
  const connect = async (engine: string, exitCode = 0) =>
    connectEnvironmentAccount(
      { directory, workspaceId: "test", currentContext, limits },
      {
        open: ({ kind, command, cwd, title }) => {
          expect(kind).toBe("login");
          expect(cwd).toBe(directory);
          expect(command).toEqual(["podman", "start"]);
          return {
            terminal: { id: "test", title, kind },
            exited: Promise.resolve(exitCode),
          };
        },
      },
      {
        context: currentContext(),
        engine,
        revision: configurationRevision(await readExecutorConfig(directory)),
      },
      async (login) => {
        expect(login.engine).toBe("codex");
        expect(login.image).toBe(image);
        expect(login.limits).toEqual({
          ...limits,
          internet: true,
          credentials: true,
          lan: false,
        });
        return {
          command: ["podman", "start"],
          close: async (save) => {
            kept.push(save);
          },
        };
      },
    );
  expect((await connect("codex")).status).toBe("permissions");
  context.credentials = true;
  expect((await connect("opencode")).status).toBe("changed");
  expect((await connect("codex", 1)).status).toBe("loginFailed");
  expect(await readFile(path, "utf8")).toBe(before);
  expect((await connect("codex")).status).toBe("ready");
  expect(kept).toEqual([false, true]);
  expect((await inspect()).accounts).toEqual(["codex"]);
  const config = await readExecutorConfig(directory);
  expect(config.accounts?.codex).toStartWith("codebun-account-codex-");
  expect(() =>
    validateExecutorConfig(
      { ...config, accounts: { claude: config.accounts?.codex } },
      path,
    ),
  ).toThrow("accounts");
  expect(() =>
    validateExecutorConfig(
      { ...config, accounts: { codex: "/host/home" } },
      path,
    ),
  ).toThrow("accounts");
  expect((await connect("codex", 1)).status).toBe("loginFailed");
  expect(await readExecutorConfig(directory)).toEqual(config);
  const check = {
    engine: "codex",
    healthCheck: true,
    readOnly: true,
    files: {},
    prompt: "",
    limits: { ...context, credentials: true },
  };
  const argv = await buildRunArguments(check, config, {
    containerName: "test",
    networkArguments: ["--network=none"],
    signal: new AbortController().signal,
  });
  expect(argv.join(" ")).not.toContain("codebun-account-");
  const reduced = await install(["claude"], {
    revision: configurationRevision(config),
  });
  expect((await inspect()).accounts).toEqual([]);
  await install(["claude", "codex"], { revision: reduced.revision });
  expect((await inspect()).accounts).toEqual(["codex"]);
  expect((await readExecutorConfig(directory)).accounts).toEqual(
    config.accounts,
  );
});

test("a failed keep confirmation discards the new account volume without changing the configuration", async () => {
  const { install, directory, context, currentContext, path } =
    await environmentFixture();
  await install(["codex"]);
  context.credentials = true;
  const before = await readFile(path, "utf8");
  const decisions: boolean[] = [];
  const result = await connectEnvironmentAccount(
    { directory, workspaceId: "test", currentContext, limits },
    {
      open: ({ kind, title }) => ({
        terminal: { id: "test", title, kind },
        exited: Promise.resolve(0),
      }),
    },
    {
      context: currentContext(),
      engine: "codex",
      revision: configurationRevision(await readExecutorConfig(directory)),
    },
    async () => ({
      command: ["podman", "start"],
      close: async (keep) => {
        decisions.push(keep);
        if (keep) throw new Error("offline");
      },
    }),
  );
  expect(result).toEqual({ status: "loginFailed" });
  expect(await readFile(path, "utf8")).toBe(before);
  expect(decisions).toEqual([true, false]);
});

test("a failed configuration commit during account switch keeps the previous account and discards only the new volume", async () => {
  const { install, directory, context, currentContext, path } =
    await environmentFixture();
  await install(["codex"]);
  context.credentials = true;
  const firstRevision = configurationRevision(
    await readExecutorConfig(directory),
  );
  await connectEnvironmentAccount(
    { directory, workspaceId: "test", currentContext, limits },
    {
      open: ({ kind, title }) => ({
        terminal: { id: "test", title, kind },
        exited: Promise.resolve(0),
      }),
    },
    { context: currentContext(), engine: "codex", revision: firstRevision },
    async () => ({
      command: ["podman", "start"],
      close: async () => {},
      retirePrevious: async () => {},
      discardCreated: async () => {},
    }),
  );
  const previousConfig = await readExecutorConfig(directory);
  const previousRevision = configurationRevision(previousConfig);
  const events: string[] = [];
  await expect(
    connectEnvironmentAccount(
      { directory, workspaceId: "test", currentContext, limits },
      {
        open: ({ kind, title }) => {
          events.push("open");
          return {
            terminal: { id: "test", title, kind },
            exited: Promise.resolve(0),
          };
        },
      },
      {
        context: currentContext(),
        engine: "codex",
        revision: previousRevision,
      },
      async () => ({
        command: ["podman", "start"],
        close: async (keep) => {
          events.push(`close:${keep}`);
          await writeFile(
            path,
            JSON.stringify({ ...previousConfig, runtime: "krun" }),
          );
        },
        retirePrevious: async () => {
          events.push("retire");
        },
        discardCreated: async () => {
          events.push("discard");
        },
      }),
    ),
  ).rejects.toThrow(t("execution.configurationChanged"));
  expect(events).toEqual(["open", "close:true", "discard"]);
  expect((await readExecutorConfig(directory)).accounts?.codex).toBe(
    previousConfig.accounts?.codex,
  );
});
