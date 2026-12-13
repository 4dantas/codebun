import { expect, test } from "bun:test";
import { existsSync, rmSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import {
  agentScopesAvailable,
  agentSliceMemoryLimits,
  createAgentTemporaryDirectory,
  ownerOfAgentScope,
  scopeAgentCommand,
  spawnScopedProcess,
} from "../src/adapters/process/agent-scope";

const GIBIBYTE = 1024 ** 3;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("agent slice leaves headroom for the desktop and never takes less than half the memory", () => {
  expect(agentSliceMemoryLimits(32 * GIBIBYTE, true)).toEqual({
    high: String(26 * GIBIBYTE),
    max: String(28 * GIBIBYTE),
  });
  expect(agentSliceMemoryLimits(8 * GIBIBYTE, true)).toEqual({
    high: String(4 * GIBIBYTE),
    max: String(6 * GIBIBYTE),
  });
  expect(agentSliceMemoryLimits(8 * GIBIBYTE, false).high).toBe("infinity");
});

test("agent scope names carry the owner pid so a later start can tell abandoned scopes apart", () => {
  expect(ownerOfAgentScope("codebun-agent-4242-3-ab12cd.scope")).toBe(4242);
  expect(ownerOfAgentScope("codebun-agent-4242-3-ab12cd")).toBe(4242);
  expect(ownerOfAgentScope("app-gnome-codebun-4242.scope")).toBeUndefined();
});

test.skipIf(process.platform !== "linux")("agent directories leave room for browser sockets even with a long cache path", () => {
  const directory = createAgentTemporaryDirectory("/tmp/" + "á".repeat(60));
  try {
    expect(ownerOfAgentScope(directory.split("/").at(-1)!)).toBe(process.pid);
    expect(Buffer.byteLength(directory + "/com.google.Chrome.XXXXXX/SingletonSocket")).toBeLessThan(108);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("scoped command keeps arguments verbatim and gives the agent its own temporary directory", async () => {
  const scoped = scopeAgentCommand("agent", ["--prompt", "$HOME costs $$"], { KEEP: "1" });
  try {
    if (!agentScopesAvailable()) {
      expect(scoped.command).toBe("agent");
      expect(scoped.args).toEqual(["--prompt", "$HOME costs $$"]);
      return;
    }
    expect(scoped.command).toBe("systemd-run");
    expect(scoped.args).toContain("--expand-environment=no");
    expect(scoped.args.slice(-3)).toEqual(["agent", "--prompt", "$HOME costs $$"]);
    expect(scoped.env.KEEP).toBe("1");
    expect(existsSync(scoped.env.TMPDIR!)).toBe(true);
    expect(Buffer.byteLength(scoped.env.TMPDIR! + "/codebun-display-XXXXXXXX/wayland-codebun")).toBeLessThan(108);
    expect(ownerOfAgentScope(scoped.env.TMPDIR!.split("/").at(-1)!)).toBe(process.pid);
  } finally {
    scoped.release();
  }
  if (!agentScopesAvailable()) return;
  for (let check = 0; check < 100 && existsSync(scoped.env.TMPDIR!); check++) await Bun.sleep(50);
  expect(existsSync(scoped.env.TMPDIR!)).toBe(false);
});

test.skipIf(!agentScopesAvailable())(
  "ending an agent also ends what it detached with setsid and nohup",
  async () => {
    const agent = spawnScopedProcess({
      command: "sh",
      args: [
        "-c",
        "setsid sleep 300 >/dev/null 2>&1 < /dev/null & echo $!; nohup sleep 301 >/dev/null 2>&1 < /dev/null & echo $!; read line",
      ],
      env: process.env,
    });
    const lines = createInterface({ input: agent.stdout! });
    const detached: number[] = [];
    await new Promise<void>((resolve) =>
      lines.on("line", (line) => {
        detached.push(Number(line));
        if (detached.length === 2) resolve();
      }),
    );
    try {
      expect(detached.every(isAlive)).toBe(true);
      agent.stdin!.end("bye\n");
      await new Promise((resolve) => agent.once("exit", resolve));
      for (let check = 0; check < 100 && detached.some(isAlive); check++) await Bun.sleep(50);
      expect(detached.filter(isAlive)).toEqual([]);
    } finally {
      for (const pid of detached.filter(isAlive)) process.kill(pid, "SIGKILL");
    }
  },
);
