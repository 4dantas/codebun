import { t } from "../../src/i18n/core";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installEnvironment } from "../src/host/execution/environment";
import {
  listMachines,
  localExecutorDirectory,
  machineDirectory,
  readEnvironmentSummary,
} from "../src/host/execution/preferences";
import { readExecutorConfig } from "../src/host/execution/podman";
import { dispatchJob } from "../src/host/execution/transport";
import {
  addMachine,
  archiveMachine,
  checkMachine,
} from "../src/host/machines/registry";
import { isVirtualMachine } from "../src/host/machines/profiles";
import type { ExecutorServices } from "../src/host/execution/automatic-executor";

const roots: string[] = [];
const limits = { cpu: 2, memoryMiB: 2048, diskGiB: 10 };
const imageA = "sha256:" + "a".repeat(64);
const imageB = "sha256:" + "b".repeat(64);

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "codebun-virtual-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

function fakeServices(image: string): ExecutorServices {
  return {
    platform: async () => ({
      platform: "linux",
      architecture: "x64",
      status: "available",
    }),
    query: async ([command, argument]) =>
      command === "--runtime" ? [String(argument === "crun")] : [],
    image: async () => image,
    test: async () => ({ text: "codebun-ready" }),
    vault: {
      read: async () => null,
      write: async () => {},
      remove: async () => false,
    },
  };
}

test("concurrent requests reserve a virtual name until the profile is published", async () => {
  const root = await temporaryRoot();
  const attempts = await Promise.all(
    [" Revisão ", "REVISÃO", "revisão".normalize("NFD")].map((name) =>
      addMachine({ kind: "virtual", name }, root),
    ),
  );
  expect(attempts.map((report) => report.status).sort()).toEqual([
    "connected",
    "duplicate",
    "duplicate",
  ]);
  const machines = listMachines(root);
  expect(machines).toHaveLength(1);
  const first = machines[0]!.id;
  await archiveMachine(first, () => false, root);
  const replacement = await addMachine(
    { kind: "virtual", name: "Revisão" },
    root,
  );
  expect(replacement.status).toBe("connected");
  expect(replacement.id).not.toBe(first);
});

test("an archived or invalid target never resolves to the default executor", async () => {
  const root = await temporaryRoot();
  const created = await addMachine({ kind: "virtual", name: "Build" }, root);
  const target = created.id!;
  expect(localExecutorDirectory(undefined, root)).toBe(root);
  expect(localExecutorDirectory(target, root)).toBe(
    machineDirectory(target, root),
  );
  await archiveMachine(target, () => false, root);
  for (const stale of [target, "ssh-missing", "live-browser", ""])
    expect(() => localExecutorDirectory(stale, root)).toThrow(
      t("execution.targetChanged"),
    );
});

test("manual images remain visible on their own and alongside managed agents", async () => {
  const root = await temporaryRoot();
  const { id } = await addMachine({ kind: "virtual", name: "Manual" }, root);
  const directory = machineDirectory(id!, root);
  const path = join(directory, "executor.json");
  const manual = { runtime: "crun", images: { codex: "localhost/custom:1" } };
  await writeFile(path, JSON.stringify(manual));
  expect(listMachines(root)[0]).toMatchObject({
    configured: true,
    installed: ["codex"],
    accounts: [],
  });
  expect((await checkMachine(id!, root, false, fakeServices(imageA).platform)).executor).toBe(true);
  await writeFile(
    path,
    JSON.stringify({
      ...manual,
      images: { ...manual.images, claude: imageB },
      managed: ["claude"],
      accounts: {},
      secrets: { codex: "dedicated-key" },
    }),
  );
  expect(readEnvironmentSummary(directory)).toMatchObject({
    configured: true,
    installed: ["codex", "claude"],
    accounts: ["codex"],
  });
});

test("multiple named virtual environments have isolated configs, summaries, and archive rules", async () => {
  const root = await temporaryRoot();

  expect(await addMachine({ kind: "virtual", name: "   " }, root)).toEqual({
    status: "invalid",
  });

  const first = await addMachine(
    { kind: "virtual", name: "Sandbox Web" },
    root,
  );
  const second = await addMachine(
    { kind: "virtual", name: "Sandbox API" },
    root,
  );
  expect(first.status).toBe("connected");
  expect(second.status).toBe("connected");
  expect(first.id).toStartWith("virtual-");
  expect(second.id).toStartWith("virtual-");
  expect(first.id).not.toBe(second.id);

  const duplicate = await addMachine(
    { kind: "virtual", name: "sandbox web" },
    root,
  );
  expect(duplicate).toEqual({ status: "duplicate", id: first.id });

  const firstDirectory = machineDirectory(first.id!, root);
  const secondDirectory = machineDirectory(second.id!, root);
  expect(isVirtualMachine(firstDirectory)).toBe(true);
  expect(isVirtualMachine(secondDirectory)).toBe(true);

  const firstContext = {
    target: first.id!,
    projectId: "proj",
    conversationId: "conv",
    internet: true,
    lan: false,
    credentials: false,
    ...limits,
  };
  await installEnvironment(
    {
      currentContext: () => firstContext,
      limits,
      request: {
        context: firstContext,
        engines: ["codex"],
        allowSharedKernel: true,
      },
    },
    firstDirectory,
    fakeServices(imageA),
  );

  const secondContext = { ...firstContext, target: second.id! };
  await installEnvironment(
    {
      currentContext: () => secondContext,
      limits,
      request: {
        context: secondContext,
        engines: ["claude", "opencode"],
        allowSharedKernel: true,
      },
    },
    secondDirectory,
    fakeServices(imageB),
  );

  expect((await readExecutorConfig(firstDirectory)).managed).toEqual(["codex"]);
  expect((await readExecutorConfig(secondDirectory)).managed).toEqual([
    "claude",
    "opencode",
  ]);
  expect(readEnvironmentSummary(firstDirectory)).toEqual({
    configured: true,
    installed: ["codex"],
    accounts: [],
    runtime: "crun",
  });

  const listed = listMachines(root);
  expect(listed).toHaveLength(2);
  expect(listed.find((machine) => machine.id === first.id)).toEqual({
    id: first.id!,
    name: "Sandbox Web",
    kind: "virtual",
    configured: true,
    installed: ["codex"],
    accounts: [],
    runtime: "crun",
  });
  expect(listed.find((machine) => machine.id === second.id)).toEqual({
    id: second.id!,
    name: "Sandbox API",
    kind: "virtual",
    configured: true,
    installed: ["claude", "opencode"],
    accounts: [],
    runtime: "crun",
  });

  const checked = await checkMachine(first.id!, root, false, fakeServices(imageA).platform);
  expect(checked.status).toBe("connected");
  expect(checked.executor).toBe(true);
  expect(checked.browser).toBe(true);

  expect(await archiveMachine(first.id!, () => true, root)).toEqual({
    status: "inUse",
  });
  expect(await archiveMachine(first.id!, () => false, root)).toEqual({
    status: "archived",
    id: first.id!,
  });
  expect(listMachines(root).map((machine) => machine.id)).toEqual([second.id!]);
});

test("dispatchJob targets the named virtual directory instead of SSH or TLS", async () => {
  const root = await temporaryRoot();
  const created = await addMachine({ kind: "virtual", name: "Isolated" }, root);
  const target = created.id!;
  await writeFile(join(machineDirectory(target, root), "executor.json"), "{");
  await expect(
    dispatchJob(
      target,
      {
        engine: "codex",
        prompt: "hi",
        readOnly: true,
        files: {},
        limits: { ...limits, internet: false, lan: false, credentials: false },
      },
      new AbortController().signal,
      root,
    ),
  ).rejects.toThrow("executor.json inválido");
});
