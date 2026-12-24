import { test, expect } from "bun:test";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ClaudeAdapter } from "../src/adapters/engines/claude";
test("official Claude SDK preserves subscription streaming and real questions with permission bypass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-claude-wire-"));
  const oldPath = process.env.PATH,
    oldKey = process.env.ANTHROPIC_API_KEY;
  let session;
  try {
    const launcher = join(dir, "claude");
    await writeFile(
      launcher,
      `#!/bin/sh\nexec '${process.execPath.replace(/'/g, "'\\''")}' '${resolve("tests/fixtures/claude-wire.ts").replace(/'/g, "'\\''")}' "$@"\n`,
    );
    await chmod(launcher, 0o755);
    process.env.PATH = dir + ":" + oldPath;
    delete process.env.ANTHROPIC_API_KEY;
    const events: any[] = [];
    const permissions: any[] = [];
    const adapter = new ClaudeAdapter(launcher);
    const status = await adapter.probe();
    expect(status.authenticated).toBe(true);
    expect(status.auth).toContain("Max");
    session = await adapter.open(
      {
        actorId: "wire",
        cwd: dir,
        originCwd: dir,
        roots: [dir],
        mode: "code",
        instructions: "Fixture",
        bridge: { command: "cb", args: ["mcp-bridge"], env: {} },
      },
      {
        emit: (e) => events.push(e),
        ask: async (permission) => {
          permissions.push(permission);
          return { allow: true, text: "main.txt" };
        },
      },
    );
    expect(await session.isGoalBridgeReady!()).toBeFalse();
    expect(await session.isGoalBridgeReady!()).toBeTrue();
    const result = await session.turn("Read the fixture");
    expect(result.text).toBe("CLAUDE_WIRE_OK");
    expect(session.id).toBe("wire-session");
    expect(permissions).toHaveLength(1);
    expect(permissions[0].questions[0].question).toBe("Which file?");
    expect(events.some((e) => e.type === "usage")).toBe(true);
  } finally {
    await session?.close();
    process.env.PATH = oldPath;
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = oldKey;
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
test("steer joins the running turn; a result with a queued turn does not settle it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-claude-steer-"));
  const quote = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
  let session;
  try {
    const launcher = join(dir, "claude");
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/claude-steer.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    const events: any[] = [];
    session = await new ClaudeAdapter(launcher).open(
      { actorId: "steer", cwd: dir, originCwd: dir, roots: [dir], mode: "code", instructions: "Fixture" },
      { emit: (e) => events.push(e), ask: async () => ({ allow: true, text: "" }) },
    );
    await expect(session.steer!("early")).rejects.toThrow();
    let settled = 0;
    const turn = session.turn("first").then((r) => (settled++, r));
    await session.steer!("second");
    await Bun.sleep(150);
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
    expect(settled).toBe(0);
    const result = await turn;
    expect(result).toEqual({ text: "AB:second", status: "completed" });
    expect(settled).toBe(1);
    expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
    await expect(session.steer!("late")).rejects.toThrow();
  } finally {
    await session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
test("a steered message read after the turn ended still belongs to that turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-claude-steer-race-"));
  const quote = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
  let session;
  try {
    const launcher = join(dir, "claude");
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/claude-steer.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    const events: any[] = [];
    session = await new ClaudeAdapter(launcher).open(
      { actorId: "steer", cwd: dir, originCwd: dir, roots: [dir], mode: "code", instructions: "Fixture" },
      { emit: (e) => events.push(e), ask: async () => ({ allow: true, text: "" }) },
    );
    await expect(session.steer!("early")).rejects.toThrow();
    let settled = 0;
    const turn = session.turn("race").then((r) => (settled++, r));
    await session.steer!("second");
    await Bun.sleep(150);
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
    expect(settled).toBe(0);
    const result = await turn;
    expect(result).toEqual({ text: "AB:second", status: "completed" });
    expect(settled).toBe(1);
    expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
    await expect(session.steer!("late")).rejects.toThrow();
  } finally {
    await session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
