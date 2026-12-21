import { t } from "../../src/i18n/core";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorContext } from "../src/contracts/local-executor";
import {
  saveLocalExecutor,
  inspectLocalExecutor,
} from "../src/host/execution/local-executor";
import { readExecutorConfig } from "../src/host/execution/podman";

const directories: string[] = [];
const offline: ExecutorContext = {
  engine: "codex",
  projectId: "project",
  conversationId: "conversation",
  internet: false,
  lan: false,
  credentials: false,
};
const choices = { runtime: "crun" as const, image: "localhost/offline:1" };
const codexImage = "localhost/codebun-codex:1";

async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "executor-setup-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function queryPodman(parameters: string[]) {
  const [command, argument, name] = parameters;
  if (command === "--runtime")
    return argument === "crun" ? ["true"] : undefined;
  if (command === "images") return ["<none>:<none>", choices.image, codexImage];
  if (command === "network" && argument === "ls")
    return ["bridge", "podman", "host", "egress"];
  if (command === "secret" && argument === "ls") return ["dedicated-key"];
  if (
    argument === "exists" &&
    [choices.image, codexImage, "egress", "dedicated-key"].includes(name)
  )
    return [];
  throw new Error("Unexpected Podman command");
}

test("a private first configuration uses only the explicitly chosen local resources", async () => {
  const directory = await temporaryDirectory();
  const inspect = () => inspectLocalExecutor(offline, directory, queryPodman);
  expect(await inspect()).toEqual({
    status: "missing",
    images: [codexImage, choices.image],
    runtimes: ["crun"],
  });
  const request = {
    context: offline,
    choices: { ...choices, network: "egress", secret: "dedicated-key" },
  };
  await saveLocalExecutor(() => offline, request, directory, queryPodman);
  const path = join(directory, "executor.json");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await readExecutorConfig(directory)).toMatchObject({
    runtime: "crun",
    images: { codex: choices.image },
    secrets: {},
  });
  expect(await readFile(path, "utf8")).not.toContain("egress");
  expect(await inspect()).toEqual({ status: "ready" });
  await expect(
    saveLocalExecutor(() => offline, request, directory, queryPodman),
  ).rejects.toThrow("EEXIST");
});

test.each([
  [true, false, "internetNetwork"],
  [true, true, "fullNetwork"],
  [false, true, "lanNetwork"],
] as const)(
  "only the requested network and secret are mapped for internet %p and LAN %p",
  async (internet, lan, field) => {
    const context = { ...offline, internet, lan, credentials: true };
    const directory = await temporaryDirectory();
    const report = await inspectLocalExecutor(context, directory, queryPodman);
    expect(report.networks).toEqual(["egress"]);
    expect(report.secrets).toEqual(["dedicated-key"]);
    await saveLocalExecutor(
      () => context,
      {
        context,
        choices: { ...choices, network: "egress", secret: "dedicated-key" },
      },
      directory,
      queryPodman,
    );
    expect(
      JSON.parse(await readFile(join(directory, "executor.json"), "utf8")),
    ).toEqual({
      runtime: "crun",
      images: { codex: choices.image },
      [field]: "egress",
      secrets: { codex: "dedicated-key" },
    });
  },
);

test("invalid JSON is reported without leaking its contents or replacing the file", async () => {
  const directory = await temporaryDirectory();
  const path = join(directory, "executor.json");
  await writeFile(path, "invalid-secret-value");
  expect(await inspectLocalExecutor(offline, directory, queryPodman)).toEqual({
    status: "invalid",
  });
  await expect(readExecutorConfig(directory)).rejects.toThrow(
    "executor.json inválido: verifique a sintaxe do JSON",
  );
  await expect(
    saveLocalExecutor(
      () => offline,
      { context: offline, choices },
      directory,
      queryPodman,
    ),
  ).rejects.toThrow("EEXIST");
  expect(await readFile(path, "utf8")).toBe("invalid-secret-value");
});

test("setup fails closed when a selection is unavailable or the policy changes", async () => {
  const directory = await temporaryDirectory();
  const context = { ...offline, internet: true, credentials: true };
  const selected = { ...choices, network: "egress", secret: "dedicated-key" };
  for (const change of [
    { runtime: "krun" as const },
    { image: "other" },
    { network: "host" },
    { secret: "unknown" },
  ]) {
    await expect(
      saveLocalExecutor(
        () => context,
        { context, choices: { ...selected, ...change } },
        directory,
        queryPodman,
      ),
    ).rejects.toThrow(t("execution.optionsChanged"));
  }
  let current = context;
  await expect(
    saveLocalExecutor(
      () => current,
      { context, choices: selected },
      directory,
      async (parameters) => {
        current = offline;
        return queryPodman(parameters);
      },
    ),
  ).rejects.toThrow(t("execution.settingsChanged"));
  expect(await Bun.file(join(directory, "executor.json")).exists()).toBe(false);
});

test("the bundled Codex image cannot be configured without internet and credentials", async () => {
  const directory = await temporaryDirectory();
  expect(
    await saveLocalExecutor(
      () => offline,
      { context: offline, choices: { ...choices, image: codexImage } },
      directory,
      queryPodman,
    ),
  ).toEqual({ status: "permissions" });
  expect(await Bun.file(join(directory, "executor.json")).exists()).toBe(false);
});

test("missing Podman or a missing configured runtime has an actionable status", async () => {
  const directory = await temporaryDirectory();
  expect(
    await inspectLocalExecutor(offline, directory, async () => undefined),
  ).toEqual({ status: "podman" });
  await writeFile(
    join(directory, "executor.json"),
    JSON.stringify({ images: { codex: choices.image } }),
  );
  expect(await inspectLocalExecutor(offline, directory, queryPodman)).toEqual({
    status: "runtime",
  });
});

test("Codex's bundled image is never offered to another engine", async () => {
  const directory = await temporaryDirectory();
  const context = {
    ...offline,
    engine: "claude",
    internet: true,
    credentials: true,
  };
  const report = await inspectLocalExecutor(context, directory, queryPodman);
  expect(report.images).not.toContain(codexImage);
  await expect(
    saveLocalExecutor(
      () => context,
      {
        context,
        choices: {
          ...choices,
          image: codexImage,
          network: "egress",
          secret: "dedicated-key",
        },
      },
      directory,
      queryPodman,
    ),
  ).rejects.toThrow(t("execution.optionsChanged"));
  expect(await Bun.file(join(directory, "executor.json")).exists()).toBe(false);
});

test("completing missing mappings preserves existing engines, runtime, networks and secrets", async () => {
  const directory = await temporaryDirectory();
  const context = { ...offline, internet: true, lan: true, credentials: true };
  const path = join(directory, "executor.json");
  const previous = {
    runtime: "crun",
    images: { claude: "localhost/claude:1" },
    internetNetwork: "public-only",
    secrets: { claude: "claude-key" },
  };
  await writeFile(path, JSON.stringify(previous));
  const report = await inspectLocalExecutor(context, directory, queryPodman);
  expect(report.status).toBe("missing");
  expect(report.runtimes).toBeUndefined();
  expect(report.revision).toBeString();
  const request = {
    context,
    revision: report.revision,
    choices: {
      runtime: "krun" as const,
      image: codexImage,
      network: "egress",
      secret: "dedicated-key",
    },
  };
  await saveLocalExecutor(() => context, request, directory, queryPodman);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...previous,
    images: { ...previous.images, codex: codexImage },
    fullNetwork: "egress",
    secrets: { ...previous.secrets, codex: "dedicated-key" },
  });
  await expect(
    saveLocalExecutor(() => context, request, directory, queryPodman),
  ).rejects.toThrow(t("execution.configurationChanged"));
});

test("only missing network choices are returned, and an edit during setup wins", async () => {
  const directory = await temporaryDirectory();
  const path = join(directory, "executor.json");
  const previous = { runtime: "crun", images: { codex: choices.image } };
  await writeFile(path, JSON.stringify(previous));
  const context = { ...offline, internet: true };
  const report = await inspectLocalExecutor(context, directory, queryPodman);
  expect(report.images).toBeUndefined();
  expect(report.networks).toEqual(["egress"]);
  const external = JSON.stringify({
    ...previous,
    internetNetwork: "elsewhere",
  });
  await expect(
    saveLocalExecutor(
      () => context,
      { context, revision: report.revision, choices: { network: "egress" } },
      directory,
      async (parameters) => {
        if (parameters[0] === "network" && parameters[1] === "ls")
          await writeFile(path, external);
        return queryPodman(parameters);
      },
    ),
  ).rejects.toThrow(t("execution.configurationChanged"));
  expect(await readFile(path, "utf8")).toBe(external);
});

test("two requests from the same revision cannot silently replace each other's mappings", async () => {
  const directory = await temporaryDirectory();
  const path = join(directory, "executor.json");
  await writeFile(path, JSON.stringify({ runtime: "crun", images: {} }));
  const { revision } = await inspectLocalExecutor(
    offline,
    directory,
    queryPodman,
  );
  const attempts = await Promise.allSettled(
    ["claude", "codex"].map((engine) => {
      const context = { ...offline, engine };
      return saveLocalExecutor(
        () => context,
        { context, revision, choices: { image: choices.image } },
        directory,
        queryPodman,
      );
    }),
  );
  expect(
    attempts.filter((attempt) => attempt.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    Object.keys((await readExecutorConfig(directory)).images),
  ).toHaveLength(1);
});
