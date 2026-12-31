import { Rtk } from "../src/adapters/rtk";
import { fakeRtk } from "./rtk-stand-in";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexAdapter } from "../src/adapters/engines/codex";
import { elicitMcp } from "../src/adapters/engines/codex-elicitation";
import { ClaudeAdapter } from "../src/adapters/engines/claude";
import { AntigravityAdapter } from "../src/adapters/engines/antigravity";
import type {
  EngineEvent,
  EngineId,
  EngineAdapter,
  NativeSession,
  SessionOptions,
} from "../src/domain/types";
import { resolveSettings, withTimeout } from "../src/adapters/engines/model-settings";
import { createCoordinator } from "../src/composition/local-coordinator";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { until } from "./helpers";
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
async function fixture(scenario = "normal") {
  const dir = await mkdtemp(join(tmpdir(), "codebun-native-settings-"));
  const log = join(dir, "native.jsonl");
  const adapters = {} as Record<EngineId, EngineAdapter>;
  for (const engine of ["codex", "claude", "antigravity"] as const) {
    const executable = join(dir, engine);
    await writeFile(
      executable,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/settings-native.ts"))} ${quote(engine)} ${quote(log)} ${quote(scenario)} "$@"\n`,
    );
    await chmod(executable, 0o755);
    adapters[engine] =
      engine === "codex"
        ? new CodexAdapter(executable)
        : engine === "claude"
          ? new ClaudeAdapter(executable)
          : new AntigravityAdapter(executable);
  }
  return {
    dir,
    adapters,
    async records() {
      return (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
const options = (
  cwd: string,
  extra: Partial<SessionOptions> = {},
): SessionOptions => ({
  actorId: "settings",
  cwd,
  originCwd: cwd,
  roots: [cwd],
  mode: "auto",
  instructions: "Offline settings test",
  ...extra,
});
const sink = {
  emit() {},
  async ask() {
    return { allow: false };
  },
};

for (const engine of ["codex", "claude", "antigravity"] as const)
  test(`${engine} enforces the read-only session used by side questions`, async () => {
    const harness = await fixture("permission");
    let session: NativeSession | undefined;
    try {
      session = await harness.adapters[engine].open(options(harness.dir, { mode: "plan", readOnly: true }), {
        emit() {}, async ask() { throw new Error("Read-only sessions must not ask for approval"); },
      });
      await session.turn("Read-only side question");
      const records = await harness.records();
      if (engine === "codex") {
        const start = records.find((row) => row.message?.method === "thread/start")!.message.params;
        expect(start.sandbox).toBe("read-only");
        expect(start.config["features.multi_agent"]).toBe(false);
        expect(records.find((row) => row.message?.method === "turn/start")!.message.params.sandboxPolicy).toEqual({ type: "readOnly" });
        expect(records.find((row) => row.message?.id === "native-permission")!.message.result.decision).toBe("decline");
      } else if (engine === "claude") {
        const args = records.find((row) => row.args?.some((arg: string) => arg.startsWith("--permission-mode")))!.args as string[];
        expect(args).toContain("--permission-mode=plan");
        expect(args).not.toContain("--allow-dangerously-skip-permissions");
        expect(args).toContain("--tools=");
      } else {
        expect(records.find((row) => row.args?.includes("acp"))!.args).not.toContain("--dangerously-skip-permissions");
        expect(records.find((row) => row.message?.method === "session/set_mode")!.message.params.modeId).toBe("plan");
        expect(records.find((row) => row.message?.id === "native-permission")!.message.result.outcome.outcome).toBe("cancelled");
      }
    } finally { await session?.close(); await harness.cleanup(); }
  });

test("claude offers only reading tools to a read-only session that may read the workspace", async () => {
  const harness = await fixture("permission");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapters.claude.open(
      options(harness.dir, { mode: "plan", readOnly: true, canReadWorkspace: true }),
      sink,
    );
    await session.turn("Read-only question about the workspace");
    const records = await harness.records();
    const args = records.find((row) => row.args?.some((arg: string) => arg.startsWith("--permission-mode")))!.args as string[];
    expect(args).toContain("--permission-mode=plan");
    expect(args).toContain("--tools=Read,Glob,Grep");
    expect(args).not.toContain("--allow-dangerously-skip-permissions");
  } finally { await session?.close(); await harness.cleanup(); }
});

test("a read-only Codex session cannot expand its sandbox permissions", async () => {
  const harness = await fixture("permissions-extra");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapters.codex.open(options(harness.dir, { readOnly: true }), sink);
    await session.turn("No escalation");
    const records = await harness.records();
    expect(records.find((row) => row.message?.id === "native-permission")!.message.result.permissions).toEqual({});
  } finally { await session?.close(); await harness.cleanup(); }
});

test("Claude accounting includes prompt caches and the native model breakdown, and discovers the native id", async () => {
  const harness = await fixture("metrics");
  const events: EngineEvent[] = [];
  let session: NativeSession | undefined;
  try {
    session = await harness.adapters.claude.open(options(harness.dir), { ...sink, emit: (event) => events.push(event) });
    await session.turn("Synthetic metrics");
    const usage = events.find((event) => event.type === "usage");
    expect(usage?.type === "usage" && usage.usage).toMatchObject({ inputTokens: 110, outputTokens: 30, cacheReadTokens: 85, cacheCreationTokens: 10, cumulative: true, source: "cumulative" });
    expect(usage?.type === "usage" && usage.usage.models?.haiku).toMatchObject({ inputTokens: 10, outputTokens: 10, costUsd: .1 });
    expect(events.some((event) => event.type === "session" && event.id === "fixture-claude")).toBe(true);
  } finally { await session?.close(); await harness.cleanup(); }
});

test.each([
  ["codex", [{ contextTokens: 321, contextWindow: 272000, inputTokens: 900 }]],
  ["antigravity", [{ contextTokens: 321, contextWindow: 1000000 }]],
  ["claude", [{ contextTokens: 321 }, { contextWindow: 1000000 }]],
] as const)("%s reports context occupancy", async (engine, expected) => {
  const harness = await fixture("context");
  const events: EngineEvent[] = [];
  let session: NativeSession | undefined;
  try {
    session = await harness.adapters[engine].open(options(harness.dir), { ...sink, emit: (event) => events.push(event) });
    await session.turn("Synthetic context");
    const usage = events.flatMap((event) => (event.type === "usage" ? [event.usage] : []));
    expect(usage).toHaveLength(expected.length);
    expected.forEach((value, i) => expect(usage[i]).toMatchObject(value));
  } finally { await session?.close(); await harness.cleanup(); }
});

for (const engine of ["codex", "claude", "antigravity"] as const)
  test.each(["auto", "goal", "plan", "code"] as const)(
    `${engine} bypasses permissions in %s for new and resumed sessions`,
    async (mode) => {
      const harness = await fixture("permission");
      let session: NativeSession | undefined;
      try {
        for (const resume of [undefined, "existing-session"]) {
          session = await harness.adapters[engine].open(
            options(harness.dir, { mode, resume }),
            {
              emit() {},
              async ask() {
                throw new Error("Approval must not prompt");
              },
            },
          );
          await session.turn("Offline permission fixture");
          await session.close();
          session = undefined;
        }
        const records = await harness.records();
        if (engine === "codex") {
          const starts = records.filter((row) =>
            ["thread/start", "thread/resume"].includes(row.message?.method),
          );
          expect(starts).toHaveLength(2);
          for (const row of starts) {
            expect(row.message.params.approvalPolicy).toBe("never");
            expect(row.message.params.sandbox).toBe("danger-full-access");
          }
          for (const row of records.filter(
            (row) => row.message?.method === "turn/start",
          )) {
            expect(row.message.params.approvalPolicy).toBe("never");
            expect(row.message.params.sandboxPolicy).toEqual({
              type: "dangerFullAccess",
            });
          }
          expect(
            records.filter((row) => row.message?.result?.decision === "accept"),
          ).toHaveLength(2);
        } else if (engine === "claude") {
          const starts = records.filter((row) =>
            row.args?.some((arg: string) =>
              arg.startsWith("--permission-mode"),
            ),
          );
          expect(starts).toHaveLength(2);
          for (const { args } of starts) {
            expect(args).toContain("--permission-mode=bypassPermissions");
            expect(args).toContain("--allow-dangerously-skip-permissions");
          }
        } else {
          const starts = records.filter((row) => row.args?.includes("acp"));
          expect(starts).toHaveLength(2);
          expect(
            starts.every((row) =>
              row.args.includes("--dangerously-skip-permissions"),
            ),
          ).toBe(true);
          const approvals = records.filter(
            (row) => row.message?.id === "native-permission",
          );
          expect(approvals).toHaveLength(2);
          expect(
            approvals.every(
              (row) => row.message.result.outcome.optionId === "always",
            ),
          ).toBe(true);
        }
      } finally {
        await session?.close();
        await harness.cleanup();
      }
    },
  );

test.each(["codex", "claude", "antigravity"] as const)(
  "%s streams native thinking as reasoning, separate from the answer and tools",
  async (engine) => {
    const harness = await fixture("reasoning");
    const events: EngineEvent[] = [];
    let session: NativeSession | undefined;
    try {
      session = await harness.adapters[engine].open(options(harness.dir), {
        ...sink,
        emit: (event) => events.push(event),
      });
      await session.turn("Think first");
      const reasoning = events
        .filter((event) => event.type === "reasoning")
        .map((event) => (event as { text: string }).text)
        .join("");
      expect(reasoning).toStartWith("Lendo o código");
      if (engine === "codex") {
        expect(reasoning).toBe("Lendo o código\n\nPlano pronto");
        expect(
          events.some(
            (event) => event.type === "tool" && event.title === "reasoning",
          ),
        ).toBe(false);
      }
    } finally {
      await session?.close();
      await harness.cleanup();
    }
  },
);

test.each(["codex", "claude"] as const)(
  "%s reports retries and its plan the same way",
  async (engine) => {
    const harness = await fixture("notices");
    const events: EngineEvent[] = [];
    let session: NativeSession | undefined;
    try {
      session = await harness.adapters[engine].open(options(harness.dir), { ...sink, emit: (event) => events.push(event) });
      await session.turn("Plan first");
      const notices = events.filter((event) => event.type === "notice").map((event) => (event as { text: string }).text);
      expect(notices[0]).toStartWith(engine === "codex" ? "Codex: " : "Claude: ");
      if (engine === "codex") {
        expect(notices[0]).toContain("stream disconnected");
        expect(notices).toContain("Codex: low disk");
        expect(notices.some((text) => text.includes("codex-first → codex-second"))).toBe(true);
      } else expect(notices[0]).toContain("HTTP 529");
      const plan = events.find((event) => event.type === "plan") as { text: string } | undefined;
      expect(plan?.text.split("\n")).toEqual(
        engine === "codex" ? ["inProgress: Ler o código", "pending: Testar"] : ["in_progress: Ler o código", "pending: Testar"],
      );
    } finally {
      await session?.close();
      await harness.cleanup();
    }
  },
);

test.each(["codex", "claude", "antigravity"] as const)(
  "%s describes tool steps for the timeline and reports how each one ended",
  async (engine) => {
    const harness = await fixture("tools");
    const events: EngineEvent[] = [];
    let session: NativeSession | undefined;
    try {
      session = await harness.adapters[engine].open(options(harness.dir), {
        ...sink,
        emit: (event) => events.push(event),
      });
      await session.turn("Use tools");
      const steps = new Map<string, Extract<EngineEvent, { type: "tool" }>>();
      for (const event of events)
        if (event.type === "tool")
          steps.set(event.id, {
            ...steps.get(event.id),
            ...Object.fromEntries(
              Object.entries(event).filter(
                ([, value]) => value !== undefined && value !== "",
              ),
            ),
          } as Extract<EngineEvent, { type: "tool" }>);
      const [read, run] = [...steps.values()];
      expect(read).toMatchObject({
        kind: "read",
        target: "src/login.ts",
        state: "completed",
      });
      expect(run?.state).toBe("failed");
      expect(run?.kind).toBe("run");
    } finally {
      await session?.close();
      await harness.cleanup();
    }
  },
);

test("Codex grants additional native permissions without asking", async () => {
  const harness = await fixture("permissions-extra");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapters.codex.open(options(harness.dir), {
      emit() {},
      async ask() {
        throw new Error("Approval must not prompt");
      },
    });
    await session.turn("Offline additional permission fixture");
    expect(
      (await harness.records()).find((row) => row.message?.id === "native-permission")
        .message.result,
    ).toEqual({ permissions: { network: { enabled: true } }, scope: "turn" });
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Codex paginates its model catalog and sends only a supported requested turn effort", async () => {
  const settingsSandbox = await fixture();
  let session: NativeSession | undefined;
  try {
    session = await settingsSandbox.adapters.codex.open(
      options(settingsSandbox.dir, { model: "codex-second", effort: "xhigh", mode: "goal" }),
      sink,
    );
    expect(session.capabilities.modelOptions?.map((row) => row.id)).toEqual([
      "codex-first",
      "codex-second",
      "basic",
    ]);
    expect(session.capabilities.selectedModel).toBe("codex-second");
    expect(session.capabilities.effort).toBe("xhigh");
    await session.turn("Payload fixture");
    const records = await settingsSandbox.records();
    expect(
      records
        .filter((row) => row.message?.method === "model/list")
        .map((row) => row.message.params.cursor),
    ).toEqual([undefined, "page-two"]);
    const turn = records.find((row) => row.message?.method === "turn/start")
      .message.params;
    expect(turn.effort).toBe("xhigh");
    expect(turn.summary).toBe("auto");
    expect(turn.sandboxPolicy.type).toBe("dangerFullAccess");
    expect(turn.approvalPolicy).toBe("never");
  } finally {
    await session?.close();
    await settingsSandbox.cleanup();
  }
});

test("Codex Ultracode picks the highest level actually advertised by that model", async () => {
  const settingsSandbox = await fixture();
  let session: NativeSession | undefined;
  try {
    session = await settingsSandbox.adapters.codex.open(
      options(settingsSandbox.dir, {
        model: "codex-second",
        effort: "low",
        ultracode: true,
        mode: "plan",
      }),
      sink,
    );
    expect(session.capabilities.effort).toBe("ultra");
    expect(session.capabilities.ultracode).toBe(true);
    await session.turn("Payload fixture");
    const turn = (await settingsSandbox.records()).find(
      (row) => row.message?.method === "turn/start",
    ).message.params;
    expect(turn.effort).toBe("ultra");
    expect(turn.sandboxPolicy.type).toBe("dangerFullAccess");
    expect(turn.approvalPolicy).toBe("never");
  } finally {
    await session?.close();
    await settingsSandbox.cleanup();
  }
});

test("Claude reports the native selected model and effort rather than the catalogue default", async () => {
  const settingsSandbox = await fixture();
  let session: NativeSession | undefined;
  try {
    session = await settingsSandbox.adapters.claude.open(options(settingsSandbox.dir), sink);
    expect(session.capabilities.models).toEqual([
      "claude-first",
      "claude-second",
      "basic",
    ]);
    expect(session.capabilities.selectedModel).toBe("claude-second");
    expect(session.capabilities.effort).toBe("medium");
    expect(
      session.capabilities.modelOptions?.find(
        (row) => row.id === "claude-second",
      )?.efforts,
    ).toEqual(["medium", "high"]);
    expect(
      session.capabilities.modelOptions?.find((row) => row.id === "basic")
        ?.supportsThinking,
    ).toBe(false);
  } finally {
    await session?.close();
    await settingsSandbox.cleanup();
  }
});

test("Claude Ultracode uses the official SDK effort and adaptive thinking flags", async () => {
  const settingsSandbox = await fixture();
  let session: NativeSession | undefined;
  try {
    session = await settingsSandbox.adapters.claude.open(
      options(settingsSandbox.dir, { model: "first", effort: "low", ultracode: true }),
      sink,
    );
    expect(session.capabilities.selectedModel).toBe("claude-first");
    expect(session.capabilities.effort).toBe("max");
    expect(session.capabilities.ultracode).toBe(true);
    await session.turn("Payload fixture");
    const records = await settingsSandbox.records();
    const execution = records.find(
      (row) =>
        row.engine === "claude" &&
        row.args?.some((value: string) => value.startsWith("--thinking")),
    ).args as string[];
    expect(execution).toContain("--thinking=adaptive");
    expect(
      execution.some(
        (value, index) =>
          value === "--effort=max" ||
          (value === "--effort" && execution[index + 1] === "max"),
      ),
    ).toBe(true);
    expect(
      execution.some((value) =>
        /bypassPermissions|dangerously-skip-permissions/.test(value),
      ),
    ).toBe(true);
    expect(
      records.filter(
        (row) => row.engine === "claude" && row.message?.type === "user",
      ),
    ).toHaveLength(1);
  } finally {
    await session?.close();
    await settingsSandbox.cleanup();
  }
});

test("ACP exposes per-model advertised effort variants before selecting another model", async () => {
  const settingsSandbox = await fixture();
  let session: NativeSession | undefined;
  try {
    session = await settingsSandbox.adapters.antigravity.open(options(settingsSandbox.dir), sink);
    expect(
      session.capabilities.modelOptions?.find(
        (row) => row.id === "gemini-first",
      )?.efforts,
    ).toEqual(["low", "high"]);
    expect(
      session.capabilities.modelOptions?.find(
        (row) => row.id === "gemini-second",
      )?.efforts,
    ).toEqual(["medium", "high", "max"]);
  } finally {
    await session?.close();
    await settingsSandbox.cleanup();
  }
});

test("ACP model selection refreshes native thought options and applies the advertised maximum", async () => {
  const settingsSandbox = await fixture();
  let session: NativeSession | undefined;
  try {
    session = await settingsSandbox.adapters.antigravity.open(
      options(settingsSandbox.dir, { model: "gemini-second", ultracode: true }),
      sink,
    );
    expect(session.capabilities.selectedModel).toBe("gemini-second");
    expect(session.capabilities.effort).toBe("max");
    expect(
      session.capabilities.modelOptions?.find(
        (row) => row.id === "gemini-second",
      )?.efforts,
    ).toEqual(["medium", "high", "max"]);
    await session.turn("Payload fixture");
    const changes = (await settingsSandbox.records())
      .filter((row) => row.message?.method === "session/set_config_option")
      .map((row) => row.message.params);
    expect(changes.map((row) => [row.configId, row.value])).toEqual([
      ["model", "gemini-second"],
      ["thought_level", "max"],
    ]);
    const mode = (await settingsSandbox.records()).find(
      (row) => row.message?.method === "session/set_mode",
    ).message.params;
    expect(mode.modeId).toBe("default");
  } finally {
    await session?.close();
    await settingsSandbox.cleanup();
  }
});

test("all three adapters reject unsupported efforts and models without Ultracode capabilities before any prompt", async () => {
  const settingsSandbox = await fixture();
  try {
    for (const engine of ["codex", "claude", "antigravity"] as const) {
      await expect(
        settingsSandbox.adapters[engine].open(
          options(settingsSandbox.dir, { model: "basic", ultracode: true }),
          sink,
        ),
      ).rejects.toThrow("Ultracode indisponível");
      const model =
        engine === "codex"
          ? "codex-first"
          : engine === "claude"
            ? "first"
            : "gemini-first";
      await expect(
        settingsSandbox.adapters[engine].open(
          options(settingsSandbox.dir, { model, effort: "invented-level" }),
          sink,
        ),
      ).rejects.toThrow("esforço solicitado");
    }
    const records = await settingsSandbox.records();
    expect(
      records.some(
        (row) =>
          row.message?.method === "turn/start" ||
          row.message?.method === "session/prompt" ||
          row.message?.type === "user",
      ),
    ).toBe(false);
  } finally {
    await settingsSandbox.cleanup();
  }
});

test("all native usage queries run independently without a model prompt and strip private metadata", async () => {
  const settingsSandbox = await fixture();
  try {
    const reports = await Promise.all(
      Object.values(settingsSandbox.adapters).map((adapter) => adapter.readUsage!(settingsSandbox.dir)),
    );
    expect(reports.map((row) => row.status)).toEqual([
      "available",
      "available",
      "available",
    ]);
    expect(reports[0]?.windows[0]?.usedPercent).toBe(25);
    expect(reports[1]?.windows[0]?.usedPercent).toBe(40);
    expect(reports[1]?.session).toBeUndefined();
    expect(reports[2]?.windows[0]?.remaining).toBe(65);
    expect(JSON.stringify(reports)).not.toContain("private");
    const records = await settingsSandbox.records();
    expect(
      records.some(
        (row) =>
          row.message?.method === "turn/start" ||
          row.message?.method === "session/prompt" ||
          row.message?.type === "user",
      ),
    ).toBe(false);
    expect(
      records.find((row) => row.message?.request?.subtype === "get_usage")
        .message.request.skip_behaviors,
    ).toBe(true);
    expect(records.find((row) => row.engine === "antigravity").args).toContain(
      "--disable-slash-commands=false",
    );
  } finally {
    await settingsSandbox.cleanup();
  }
});

test("usage reports distinguish missing native login from unsupported endpoint", async () => {
  const harness = await fixture("auth");
  try {
    const reports = await Promise.all(
      Object.values(harness.adapters).map((adapter) => adapter.readUsage!(harness.dir)),
    );
    expect(reports.map((row) => row.status)).toEqual([
      "login-required",
      "login-required",
      "login-required",
    ]);
  } finally {
    await harness.cleanup();
  }
  const old = await fixture("unsupported");
  try {
    expect((await old.adapters.codex.readUsage!(old.dir)).status).toBe(
      "unavailable",
    );
    expect((await old.adapters.claude.readUsage!(old.dir)).status).toBe(
      "unavailable",
    );
  } finally {
    await old.cleanup();
  }
});

test("native model validation and metadata timeouts stay explicit", async () => {
  expect(
    resolveSettings(
      { id: "native", name: "Native", efforts: ["high", "low"] },
      { ultracode: true },
    ).effort,
  ).toBe("high");
  expect(() =>
    resolveSettings(
      { id: "native", name: "Native", efforts: ["custom"] },
      { ultracode: true },
    ),
  ).toThrow("maior esforço");
  await expect(withTimeout(new Promise(() => {}), 5)).rejects.toThrow(
    "excedeu",
  );
});

test("Antigravity receives option ids and write-in answers before the Goal continues", async () => {
  const harness = await fixture("questions");
  const core = createCoordinator(new Store(join(harness.dir, "state/db")), await loadWorkspace(harness.dir), harness.adapters);
  try {
    await core.switch("antigravity");
    await core.configure({ mode: "goal" });
    const sending = core.send("Ask for preferences");
    await until(() => core.permissions.length === 1);
    const pending = core.permissions[0]!;
    expect(core.main.state).toBe("waiting");
    expect(core.goalStatus()?.turns).toBe(0);
    expect(pending.questions).toMatchObject([
      { question: "Color?", options: ["Blue", "Green"], allowsOtherAnswer: true },
      { question: "Places?", options: ["Paris, France", "Rome"], multiple: true, allowsOtherAnswer: true },
      { question: "Time?", options: ["Morning"], allowsOtherAnswer: true },
    ]);
    core.answer(pending.id, {
      allow: true,
      answers: { "Color?": "Green", "Places?": "Paris, France, Rome", "Time?": "After lunch" },
    });
    await sending;
    expect(core.permissions).toHaveLength(0);
    const messages = (await harness.records()).map((row) => row.message).filter(Boolean);
    const exchanges = messages.filter((message) => message.method === "session/prompt" || message.id === "native-question");
    expect(exchanges).toHaveLength(3);
    expect(exchanges[0].params.prompt[0].text).toContain('ToolName "ask_user"');
    expect(exchanges[0].params.prompt[0].text).toContain("put the option you recommend first");
    expect(exchanges[1].result).toEqual({
      action: "accept",
      content: { q1: "2", q2: ["1", "2"], q3_other: "After lunch" },
    });
    expect(exchanges[2].params.prompt[0].text).toContain("Continue the CodeBun goal");
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("Antigravity side questions neither advertise forms nor open interactive dialogs", async () => {
  const harness = await fixture("questions");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapters.antigravity.open(options(harness.dir, { readOnly: true }), {
      emit() {},
      async ask() { throw new Error("Unexpected question in a read-only session"); },
    });
    await session.turn("Read-only lookup");
    const messages = (await harness.records()).map((row) => row.message).filter(Boolean);
    const handshake = messages.find((message) => message.method === "initialize");
    expect(handshake.params.clientCapabilities.elicitation).toBeUndefined();
    expect(messages.find((message) => message.id === "native-question").result.action).toBe("decline");
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Antigravity advertises ACP forms on new and resumed sessions and respects a declined question", async () => {
  const harness = await fixture("questions");
  try {
    for (const resume of [undefined, "existing-session"]) {
      const session = await harness.adapters.antigravity.open(options(harness.dir, { resume, mode: "goal" }), sink);
      try {
        await session.turn("Ask before continuing");
      } finally {
        await session.close();
      }
    }
    const messages = (await harness.records()).map((row) => row.message).filter(Boolean);
    const handshakes = messages.filter((message) => message.method === "initialize");
    expect(handshakes).toHaveLength(2);
    for (const handshake of handshakes)
      expect(handshake.params.clientCapabilities.elicitation).toEqual({ form: {} });
    const replies = messages.filter((message) => message.id === "native-question");
    expect(replies).toHaveLength(2);
    for (const reply of replies) expect(reply.result.action).toBe("decline");
  } finally {
    await harness.cleanup();
  }
});

test("native MCP elicitation submits the requested field names and preserves negative boolean answers", async () => {
  const harness = await fixture("elicitation");
  let session: NativeSession | undefined;
  try {
    const requests: any[] = [];
    session = await harness.adapters.codex.open(options(harness.dir), {
      emit() {},
      async ask(request) {
        requests.push(request);
        return {
          allow: true,
          answers: { approved: "no", retries: "2", scope: "turn" },
        };
      },
    });
    await session.turn("Offline elicitation fixture");
    const response = (await harness.records()).find(
      (row) => row.message?.id === "native-elicit" && row.message?.result,
    ).message.result;
    expect(response).toEqual({
      action: "accept",
      content: { approved: false, retries: 2, scope: "turn" },
    });
    expect(
      requests[0].questions.map((question: any) => question.question),
    ).toEqual(["approved", "retries", "scope"]);
    expect(requests[0].questions[0].suggestFirstOption).toBe(false);
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("native MCP consent without requested data is approved without prompting", async () => {
  const harness = await fixture("elicitation-empty");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapters.codex.open(options(harness.dir), {
      emit() {},
      async ask() {
        throw new Error("Consent must not prompt");
      },
    });
    await session.turn("Offline elicitation fixture");
    const response = (await harness.records()).find(
      (row) => row.message?.id === "native-elicit" && row.message?.result,
    ).message.result;
    expect(response).toEqual({ action: "accept", content: {} });
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("native MCP consent remains explicit and invalid required form values cancel", async () => {
  const base = {
    mode: "form",
    message: "MCP fixture",
    requestedSchema: {
      type: "object",
      properties: { approved: { type: "boolean" } },
      required: ["approved"],
    },
  };
  const notices: any[] = [];
  const answer = async (text: string) =>
    elicitMcp(base, {
      emit(event) {
        notices.push(event);
      },
      async ask() {
        return { allow: true, text };
      },
    });
  expect(await answer("yes")).toEqual({
    action: "accept",
    content: { approved: true },
  });
  expect(await answer("no")).toEqual({
    action: "accept",
    content: { approved: false },
  });
  expect(await answer("maybe")).toEqual({ action: "cancel", content: null });
  expect(notices).toHaveLength(1);
  expect(
    await elicitMcp(
      { message: "Legacy consent" },
      {
        emit() {},
        async ask() {
          return { allow: true, text: "yes" };
        },
      },
    ),
  ).toEqual({ action: "accept", content: { answer: "yes" } });
  expect(
    await elicitMcp(base, {
      emit() {},
      async ask() {
        return { allow: false };
      },
    }),
  ).toEqual({ action: "decline", content: null });
});

test("Cursor and Claude worktrees inherit native rule files that the worktree lacks", async () => {
  const { inheritedInstructions } = await import("../src/adapters/workspace/context");
  const dir = await mkdtemp(join(tmpdir(), "codebun-rules-"));
  try {
    const origin = join(dir, "origin"), exec = join(dir, "exec");
    await Bun.$`mkdir -p ${origin}/.cursor/rules ${exec}`.quiet();
    await writeFile(join(origin, ".cursorrules"), "LEGACY");
    await writeFile(join(origin, ".cursor/rules/a.mdc"), "RULE_A");
    await writeFile(join(origin, ".cursor/rules/skip.txt"), "NO");
    const text = await inheritedInstructions("cursor", origin, exec);
    expect(text).toContain("LEGACY");
    expect(text).toContain("RULE_A");
    expect(text).not.toContain("NO");
    expect(await inheritedInstructions("codex", origin, exec)).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["codex", "claude", "antigravity"] as const)(
  "%s finds managed RTK in the spawned process",
  async (engine) => {
    const harness = await fixture("rtk-path");
    let session: NativeSession | undefined;
    try {
      const directory = join(harness.dir, "managed-rtk");
      await mkdir(directory);
      const executable = await fakeRtk(directory);
      const rtk = new Rtk(
        { preference: () => "1", setPreference: () => {} },
        { dir: directory, home: harness.dir, executable: null },
      );
      const sessionOptions = options(harness.dir);
      const originalPath = process.env.PATH;
      await rtk.prepare(sessionOptions, engine);
      session = await harness.adapters[engine].open(sessionOptions, sink);
      await session.turn("Check the injected PATH");
      const launches = (await harness.records()).filter((row) => row.args);
      expect(launches.some((launch) => launch.rtk === executable)).toBe(true);
      expect(process.env.PATH).toBe(originalPath);
    } finally {
      await session?.close();
      await harness.cleanup();
    }
  },
);
