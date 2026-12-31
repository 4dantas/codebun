import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activate, activationAddress, replacedOnDisk, watchExecutableReplacement } from "./activation";
import type { WindowIntent } from "../windows/window";

const linux = process.platform === "linux" ? test : test.skip;
const unix = test.skipIf(process.platform === "win32");
const uid = process.getuid?.() ?? -1;
const welcome = { welcome: true };

linux("activation keys are scoped to the graphical session, channel, user and canonical state directory", async () => {
  const home = await mkdtemp("/tmp/cb-scope-");
  const dir = join(home, "state");
  const env = { XDG_RUNTIME_DIR: "/run/user/test", WAYLAND_DISPLAY: "wayland-0" };
  try {
    const stable = activationAddress(dir, "stable", { env, uid });
    const alias = join(home, "alias");
    await symlink(dir, alias);
    expect(activationAddress(alias, "stable", { env, uid })).toBe(stable);
    expect(activationAddress(dir, "canary", { env, uid })).not.toBe(stable);
    expect(activationAddress(dir, "stable", { env: { ...env, WAYLAND_DISPLAY: "wayland-1" }, uid })).not.toBe(stable);
    expect(activationAddress(dir, "stable", { env, uid: uid + 1 })).not.toBe(stable);
    expect(activationAddress(join(home, "other"), "stable", { env, uid })).not.toBe(stable);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

unix("two launches elect one owner, replay one request only once, and report a failed create", async () => {
  const home = await mkdtemp("/tmp/cb-ipc-");
  const address = join(home, "app");
  const opens: WindowIntent[] = [];
  const open = async (intent: WindowIntent) => {
    opens.push(intent);
    if (intent.workspace === "/bad") throw Error("create failed");
  };
  const id = randomUUID();
  const [first, second] = await Promise.all([
    activate({ address, uid, intent: welcome }, open),
    activate({ address, uid, intent: { welcome: false, workspace: "/tmp/file.code-workspace" } }, open, { requestId: id }),
  ]);
  try {
    expect(first.forwarded).toBe(false);
    expect(second.forwarded).toBe(true);
    expect((await lstat(home)).mode & 0o777).toBe(0o700);
    const another = { welcome: false, launchDirectory: "/project" };
    await Promise.all([
      activate({ address, uid, intent: another }, open),
      activate({ address, uid, intent: { welcome: true } }, open, { requestId: id }),
    ]);
    expect(opens).toEqual([{ welcome: false, workspace: "/tmp/file.code-workspace" }, another]);
    await expect(activate({ address, uid, intent: { welcome: false, workspace: "/bad" } }, open)).rejects.toThrow("create failed");
  } finally {
    if (!first.forwarded) await first.stop();
    if (!second.forwarded) await second.stop();
    await rm(home, { recursive: true, force: true });
  }
});

unix("a killed owner leaves a socket which a new owner can replace", async () => {
  const home = await mkdtemp("/tmp/cb-dead-");
  const address = join(home, "app");
  const source = import.meta.resolve("./activation.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    const { activate } = await import(${JSON.stringify(source)});
    const owner = await activate({address: ${JSON.stringify(address)}, uid: process.getuid(), intent: {welcome:true}}, async () => {});
    if (owner.forwarded) throw new Error("unexpected owner");
    console.log("ready");
    setInterval(() => {}, 1000);
  `], { stdout: "pipe", stderr: "inherit" });
  try {
    const reader = child.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
    } finally {
      reader.releaseLock();
    }
    child.kill("SIGKILL");
    await child.exited;
    expect((await lstat(address + ".sock")).isSocket()).toBe(true);
    const second = await activate({ address, uid, intent: welcome }, async () => {});
    expect(second.forwarded).toBe(false);
    if (!second.forwarded) await second.stop();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
    await rm(home, { recursive: true, force: true });
  }
});

unix("activation forwards only validated launch fields to the owner", async () => {
  const home = await mkdtemp("/tmp/cb-intent-");
  const address = join(home, "app");
  const opens: WindowIntent[] = [];
  const owner = await activate({ address, uid, intent: welcome }, async (intent) => { opens.push(intent); });
  try {
    const intent = { welcome: false, workspace: "/project", launchDirectory: "/shell", version: "override", statePath: "/other" };
    expect((await activate({ address, uid, intent }, async () => {})).forwarded).toBe(true);
    expect(opens).toEqual([{ welcome: false, workspace: "/project", launchDirectory: "/shell" }]);
    await expect(activate({ address, uid, intent: { ...intent, workspace: "relative" } }, async () => {})).rejects.toThrow("Invalid window request");
    expect(opens).toHaveLength(1);
  } finally {
    if (!owner.forwarded) await owner.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("a process whose binary an install replaced knows it", async () => {
  const home = await mkdtemp(join(tmpdir(), "cb-replaced-"));
  try {
    const [old, fresh] = [join(home, "old"), join(home, "fresh")];
    await writeFile(old, "a");
    await writeFile(fresh, "b");
    expect(replacedOnDisk(old, old)).toBe(false);
    expect(replacedOnDisk(old, fresh)).toBe(true);
    expect(replacedOnDisk(old, join(home, "gone"))).toBe(true);
    expect(replacedOnDisk(join(home, "no-proc"), old)).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

unix("an owner an install replaced hands the next launch over and keeps out of its way", async () => {
  const home = await mkdtemp("/tmp/cb-handover-");
  const address = join(home, "app");
  const old: WindowIntent[] = [];
  const fresh: WindowIntent[] = [];
  let replaced = false;
  const owner = await activate({ address, uid, intent: welcome }, async (intent) => { old.push(intent); }, { replaced: () => replaced });
  let next: Awaited<ReturnType<typeof activate>> | undefined;
  try {
    replaced = true;
    next = await activate({ address, uid, intent: { welcome: false, workspace: "/project" } }, async (intent) => { fresh.push(intent); });
    expect(next.forwarded).toBe(false);
    if (!owner.forwarded) await owner.stop();
    expect((await activate({ address, uid, intent: { welcome: false, workspace: "/other" } }, async () => {})).forwarded).toBe(true);
    expect(old).toEqual([]);
    expect(fresh).toEqual([{ welcome: false, workspace: "/other" }]);
  } finally {
    if (!owner.forwarded) await owner.stop();
    if (next && !next.forwarded) await next.stop();
    await rm(home, { recursive: true, force: true });
  }
});

unix(
  "macOS activation scopes a private socket to the user, channel and state",
  async () => {
    const directory = await mkdtemp("/tmp/cb-mac-activation-");
    try {
      const state = join(directory, "state");
      const address = activationAddress(state, "stable", { env: {}, uid: uid, platform: "darwin" });
      expect(address).toStartWith(`/tmp/codebun-${uid}/`);
      expect(
        activationAddress(state, "stable", { env: { DISPLAY: ":1", XDG_RUNTIME_DIR: directory }, uid: uid, platform: "darwin" }),
      ).toBe(address);
      expect(activationAddress(state, "canary", { env: {}, uid: uid, platform: "darwin" })).not.toBe(
        address,
      );
      expect(
        activationAddress(state, "stable", { env: {}, uid: uid + 1, platform: "darwin" }),
      ).not.toBe(address);
      expect(
        activationAddress(join(directory, "other"), "stable", { env: {}, uid: uid, platform: "darwin" }),
      ).not.toBe(address);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("macOS detects replacement of the executable without procfs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cb-executable-"));
  const path = join(directory, "bun");
  try {
    await writeFile(path, "old");
    const wasReplaced = watchExecutableReplacement(path, "darwin");
    expect(wasReplaced()).toBe(false);
    await rename(path, join(directory, "bun-previous"));
    await writeFile(path, "new");
    expect(wasReplaced()).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
