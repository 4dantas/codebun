import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { activate, activationAddress, replacedOnDisk } from "./activation";
import type { WindowIntent } from "../windows/window";

const linux = process.platform === "linux" ? test : test.skip;
const uid = process.getuid?.() ?? -1;
const welcome = { welcome: true };

linux("activation keys are scoped to the graphical session, channel, user and canonical state directory", async () => {
  const home = await mkdtemp("/tmp/cb-scope-");
  const dir = join(home, "state");
  const env = { XDG_RUNTIME_DIR: "/run/user/test", WAYLAND_DISPLAY: "wayland-0" };
  try {
    const stable = activationAddress(dir, "stable", env, uid);
    const alias = join(home, "alias");
    await symlink(dir, alias);
    expect(activationAddress(alias, "stable", env, uid)).toBe(stable);
    expect(activationAddress(dir, "canary", env, uid)).not.toBe(stable);
    expect(activationAddress(dir, "stable", { ...env, WAYLAND_DISPLAY: "wayland-1" }, uid)).not.toBe(stable);
    expect(activationAddress(dir, "stable", env, uid + 1)).not.toBe(stable);
    expect(activationAddress(join(home, "other"), "stable", env, uid)).not.toBe(stable);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

linux("two launches elect one owner, replay one request only once, and report a failed create", async () => {
  const home = await mkdtemp("/tmp/cb-ipc-");
  const address = join(home, "app");
  const opens: WindowIntent[] = [];
  const open = async (intent: WindowIntent) => {
    opens.push(intent);
    if (intent.workspace === "/bad") throw Error("create failed");
  };
  const id = randomUUID();
  const [first, second] = await Promise.all([
    activate(address, uid, welcome, open),
    activate(address, uid, { welcome: false, workspace: "/tmp/file.code-workspace" }, open, id),
  ]);
  try {
    expect(first.forwarded).toBe(false);
    expect(second.forwarded).toBe(true);
    expect((await lstat(home)).mode & 0o777).toBe(0o700);
    const another = { welcome: false, launchDirectory: "/project" };
    await Promise.all([
      activate(address, uid, another, open),
      activate(address, uid, { welcome: true }, open, id),
    ]);
    expect(opens).toEqual([{ welcome: false, workspace: "/tmp/file.code-workspace" }, another]);
    await expect(activate(address, uid, { welcome: false, workspace: "/bad" }, open)).rejects.toThrow("create failed");
  } finally {
    if (!first.forwarded) await first.stop();
    if (!second.forwarded) await second.stop();
    await rm(home, { recursive: true, force: true });
  }
});

linux("a killed owner leaves a socket which a new owner can replace", async () => {
  const home = await mkdtemp("/tmp/cb-dead-");
  const address = join(home, "app");
  const source = join(import.meta.dir, "activation.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    const { activate } = await import(${JSON.stringify(source)});
    const owner = await activate(${JSON.stringify(address)}, process.getuid(), {welcome:true}, async () => {});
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
    const second = await activate(address, uid, welcome, async () => {});
    expect(second.forwarded).toBe(false);
    if (!second.forwarded) await second.stop();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
    await rm(home, { recursive: true, force: true });
  }
});

linux("activation forwards only validated launch fields to the owner", async () => {
  const home = await mkdtemp("/tmp/cb-intent-");
  const address = join(home, "app");
  const opens: WindowIntent[] = [];
  const owner = await activate(address, uid, welcome, async (intent) => { opens.push(intent); });
  try {
    const intent = { welcome: false, workspace: "/project", launchDirectory: "/shell", version: "override", statePath: "/other" };
    expect((await activate(address, uid, intent, async () => {})).forwarded).toBe(true);
    expect(opens).toEqual([{ welcome: false, workspace: "/project", launchDirectory: "/shell" }]);
    await expect(activate(address, uid, { ...intent, workspace: "relative" }, async () => {})).rejects.toThrow("Invalid window request");
    expect(opens).toHaveLength(1);
  } finally {
    if (!owner.forwarded) await owner.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("a process whose binary an install replaced knows it", async () => {
  const home = await mkdtemp("/tmp/cb-replaced-");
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

linux("an owner an install replaced hands the next launch over and keeps out of its way", async () => {
  const home = await mkdtemp("/tmp/cb-handover-");
  const address = join(home, "app");
  const old: WindowIntent[] = [];
  const fresh: WindowIntent[] = [];
  let replaced = false;
  const owner = await activate(address, uid, welcome, async (intent) => { old.push(intent); }, undefined, () => replaced);
  let next: Awaited<ReturnType<typeof activate>> | undefined;
  try {
    replaced = true;
    next = await activate(address, uid, { welcome: false, workspace: "/project" }, async (intent) => { fresh.push(intent); });
    expect(next.forwarded).toBe(false);
    if (!owner.forwarded) await owner.stop();
    expect((await activate(address, uid, { welcome: false, workspace: "/other" }, async () => {})).forwarded).toBe(true);
    expect(old).toEqual([]);
    expect(fresh).toEqual([{ welcome: false, workspace: "/other" }]);
  } finally {
    if (!owner.forwarded) await owner.stop();
    if (next && !next.forwarded) await next.stop();
    await rm(home, { recursive: true, force: true });
  }
});
