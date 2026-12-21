import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCodeAdapter } from "../src/adapters/engines/opencode";
import { openCodeUsage } from "../src/adapters/engines/usage";
import { nativeAdapters } from "../src/adapters/engines";
import type { EventSink, SessionOptions } from "../src/domain/types";
import { setCoreLocale } from "../src/i18n/core";

afterEach(() => setCoreLocale("pt"));

async function openCodeFixture() {
  const cwd = await mkdtemp(join(tmpdir(), "codebun-opencode-"));
  const command = join(cwd, "opencode");
  const log = join(cwd, "requests.jsonl");
  const fixture = join(import.meta.dir, "fixtures/opencode-acp.ts");
  await writeFile(command, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "${log}" "$@"\n`);
  await chmod(command, 0o755);
  const options: SessionOptions = {
    actorId: "principal", cwd, originCwd: cwd, roots: [cwd, join(cwd, "second")],
    mode: "plan", model: "local/large", instructions: "Use CodeBun",
    bridge: { command: "cb", args: ["mcp-bridge"], env: {} },
    mcp: { docs: { type: "http", url: "https://docs.example/mcp" } },
  };
  const sink: EventSink = { emit() {}, async ask() { return { allow: false }; } };
  const requests = async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { cwd, adapter: new OpenCodeAdapter(command), options, sink, requests, close: () => rm(cwd, { recursive: true, force: true }) };
}

test("OpenCode is built in, discovers provider models and negotiates Plan, MCP and multiple roots over ACP", async () => {
  expect(nativeAdapters().opencode).toBeInstanceOf(OpenCodeAdapter);
  const fixture = await openCodeFixture();
  const { adapter, options, sink, requests, cwd } = fixture;
  try {
    expect(await adapter.probe()).toMatchObject({ engine: "opencode", available: true, version: "opencode v2.5.1" });
    expect((await adapter.seedModels(cwd)).map(model => model.id)).toEqual(["local/small", "local/large"]);
    const session = await adapter.open(options, sink);
    try {
      expect(session.capabilities).toMatchObject({ selectedModel: "local/large", resume: true, plan: true });
      expect(await session.turn("hello")).toEqual({ text: "received", status: "completed" });
      const calls = await requests();
      expect(calls[1].params).toMatchObject({
        cwd, additionalDirectories: [options.roots[1]],
        mcpServers: [{ name: "codebun", command: "cb", args: ["mcp-bridge"] }, { name: "docs", type: "http" }],
      });
      expect(calls[2].params).toMatchObject({ configId: "mode", value: "plan" });
      expect(calls[3].params).toMatchObject({ configId: "model", value: "local/large" });
    } finally {
      await session.close();
    }
    const resumed = await adapter.open({ ...options, mode: "auto", resume: session.id }, sink);
    await resumed.close();
    expect((await requests()).find(call => call.method === "session/resume")?.params.sessionId).toBe(session.id);
  } finally {
    await fixture.close();
  }
});

test("OpenCode reports local usage from stats without inventing limits", async () => {
  setCoreLocale("en");
  const fixture = await openCodeFixture();
  try {
    const report = await fixture.adapter.readUsage(fixture.cwd);
    expect(report).toMatchObject({
      engine: "opencode",
      status: "available",
      windows: [],
      source: "OpenCode CLI · stats --json",
    });
    expect(report.checkedAt).toEqual(expect.any(String));
    expect(report.summary).toBe(
      "Local usage: 12.5M tokens (1M input · 33.7K output · 77.3K reasoning · 11.4M cached) · $0.00",
    );
  } finally {
    await fixture.close();
  }
});

test("OpenCode usage explains how to install a missing CLI", async () => {
  setCoreLocale("en");
  const fixture = await openCodeFixture();
  try {
    const adapter = new OpenCodeAdapter(join(fixture.cwd, "missing-opencode"));
    const report = await adapter.readUsage(fixture.cwd);
    expect(report).toMatchObject({
      engine: "opencode",
      status: "unavailable",
      windows: [],
      summary: "Install OpenCode CLI to see usage.",
    });
  } finally {
    await fixture.close();
  }
});

async function stubOpenCode(script: string) {
  const cwd = await mkdtemp(join(tmpdir(), "codebun-opencode-usage-"));
  const command = join(cwd, "opencode");
  await writeFile(command, `#!/bin/sh\n${script}\n`);
  await chmod(command, 0o755);
  return {
    cwd,
    adapter: new OpenCodeAdapter(command),
    close: () => rm(cwd, { recursive: true, force: true }),
  };
}

test.each([
  ["a failing command", "echo 'stats failed' >&2\nexit 1"],
  ["invalid JSON", "echo 'not json'\nexit 0"],
  ["incomplete stats", "echo '{}'\nexit 0"],
])("OpenCode usage reports %s as an error", async (_name, script) => {
  setCoreLocale("en");
  const fixture = await stubOpenCode(script);
  try {
    const report = await fixture.adapter.readUsage(fixture.cwd);
    expect(report).toMatchObject({
      engine: "opencode",
      status: "error",
      windows: [],
      source: "OpenCode CLI · stats --json",
      summary: "Could not read usage from the native agent.",
    });
  } finally {
    await fixture.close();
  }
});

test("OpenCode rejects malformed stats payloads", () => {
  expect(() => openCodeUsage({})).toThrow();
});

test("OpenCode rejects models outside the session catalogue", async () => {
  const fixture = await openCodeFixture();
  try {
    await expect(fixture.adapter.open({ ...fixture.options, model: "missing/model" }, fixture.sink)).rejects.toThrow();
  } finally {
    await fixture.close();
  }
});
