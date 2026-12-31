import {
  createCoordinator,
  type LocalCoordinator,
} from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { join } from "node:path";
import { AuthenticationRequiredError } from "../src/application/authentication";
import {
  OutcomeUnknownError,
  type EngineId,
  type SessionOptions,
  type BridgeConfig,
} from "../src/domain/types";
import { ControlServer } from "../src/adapters/mcp/control";
import { finishGoal, setGoalSteps, startGoal } from "../src/domain/goal";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fixture, fakeAdapters, until } from "./helpers";
import { t } from "../src/i18n/core";

type Turn = { engine: EngineId; prompt: string; options: SessionOptions };
async function setup() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const path = join(sandbox.directory, "state/db");
  const adapters = fakeAdapters();
  const turns: Turn[] = [];
  const handlers: Partial<
    Record<EngineId, (turn: Turn) => void | Promise<void>>
  > = {};
  for (const adapter of Object.values(adapters)) {
    const open = adapter.open.bind(adapter);
    adapter.open = async (options, sink) => {
      const session = await open(options, sink);
      const nativeTurn = session.turn.bind(session);
      session.turn = async (prompt) => {
        const turn = { engine: adapter.id, prompt, options };
        turns.push(turn);
        const result = await nativeTurn(prompt);
        await handlers[adapter.id]?.(turn);
        return result;
      };
      return session;
    };
  }
  const core = createCoordinator(new Store(path), workspace, adapters);
  return { ...sandbox, path, workspace, adapters, core, turns, handlers };
}

async function invoke(
  bridge: BridgeConfig,
  method: string,
  params: unknown = {},
) {
  return await new Promise<any>((resolve, reject) => {
    const socket = createConnection(bridge.env.CODEBUN_CONTROL_SOCKET!);
    let body = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("Control fixture timed out"));
    }, 3000);
    socket.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    socket.on("connect", () =>
      socket.write(
        JSON.stringify({
          token: bridge.env.CODEBUN_CONTROL_TOKEN,
          method,
          params,
        }) + "\n",
      ),
    );
    socket.on("data", (data) => {
      body += data.toString();
    });
    socket.on("end", () => {
      clearTimeout(timeout);
      try {
        const response = JSON.parse(body);
        if (response.error) reject(new Error(response.error));
        else resolve(response.result);
      } catch (error) {
        reject(error);
      }
    });
  });
}

test("Goal continues after a normal answer and completes only through explicit principal evidence", async () => {
  const harness = await setup();
  try {
    await harness.core.configure({ mode: "goal" });
    harness.handlers.codex = () => {
      if (harness.turns.length === 2)
        harness.core.updateGoal(
          harness.core.main.id,
          "complete",
          "Implemented the requested output and verified the fixture check.",
        );
    };
    expect(await harness.core.send("Implement the complete feature")).toBe(
      true,
    );
    expect(harness.turns).toHaveLength(2);
    expect(harness.turns[0]!.prompt).toContain(
      "Implement the complete feature",
    );
    expect(harness.turns[1]!.prompt).toContain("CodeBun Goal mode is active");
    expect(harness.turns[1]!.prompt).not.toContain("CODEBUN GOAL\n");
    expect(harness.turns[1]!.prompt).toContain("Continue the CodeBun goal");
    expect(harness.core.goalStatus()).toMatchObject({
      objective: "Implement the complete feature",
      status: "complete",
      turns: 2,
      evidence:
        "Implemented the requested output and verified the fixture check.",
    });
    expect(
      harness.core.store.conversation(harness.core.conversation.id)?.goal,
    ).toEqual(harness.core.goalStatus());
    await Bun.sleep(30);
    expect(harness.turns).toHaveLength(2);
    await expect(harness.core.resumeGoal()).rejects.toThrow(/concluído/i);
    harness.handlers.codex = () => {
      harness.core.updateGoal(
        harness.core.main.id,
        "complete",
        "The new task was independently verified.",
      );
    };
    await harness.core.send("A new objective after completion");
    expect(harness.core.goalStatus()).toMatchObject({
      objective: "A new objective after completion",
      status: "complete",
      turns: 1,
    });
    expect(harness.turns).toHaveLength(3);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("Goal follows the automatic delegation setting and agent limits", async () => {
  const harness = await setup();
  try {
    harness.core.setAutoDelegate(true);
    await harness.core.send("Start in Auto");
    const auto = harness.adapters.codex.sessions.at(-1)!;
    expect(auto.options.instructions).toContain("Delegate automatically");

    await harness.core.configure({ mode: "goal" });
    const manualPolicy =
      "only if the user explicitly asks you to delegate for this objective";
    harness.handlers.codex = () => {
      harness.core.updateGoal(
        harness.core.main.id,
        "complete",
        "Verified the objective.",
      );
    };
    await harness.core.send("Continue in Goal");
    const goal = harness.adapters.codex.sessions.at(-1)!;
    expect(goal.options.resume).toBe(auto.session.id);
    expect(goal.options.instructions).toContain("Delegate automatically");
    expect(goal.options.instructions).toContain(
      "then wait_agent and integrate their results",
    );
    expect(goal.options.instructions).not.toContain(manualPolicy);

    harness.core.setAutoDelegate(false);
    await harness.core.send("Continue with manual delegation");
    expect(goal.prompts.at(-1)).toContain(manualPolicy);
    expect(goal.prompts.at(-1)).not.toContain("Delegate automatically");

    harness.core.setAutoDelegate(true);
    await harness.core.send("Continue with automatic delegation");
    expect(goal.prompts.at(-1)).toContain("Delegate automatically");
    expect(goal.prompts.at(-1)).not.toContain(manualPolicy);

    const maxActors = harness.core.maxActors;
    harness.core.setLimits({ maxActors: 1 });
    await harness.core.send("Start another objective");
    expect(goal.prompts.at(-1)).toContain(
      "The current agent limits disable CodeBun delegation",
    );
    expect(goal.prompts.at(-1)).not.toContain("Delegate automatically");
    harness.core.setLimits({ maxActors });

    await harness.core.configure({ mode: "auto" });
    harness.handlers.codex = undefined;
    await harness.core.send("Return to Auto");
    const nextAuto = harness.adapters.codex.sessions.at(-1)!;
    expect(nextAuto.options.instructions).toContain("Delegate automatically");
    expect(nextAuto.options.instructions).not.toContain(manualPolicy);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("interrupting Goal pauses the persistent objective and an explicit resume continues it", async () => {
  const harness = await setup();
  try {
    await harness.core.configure({ mode: "goal" });
    harness.adapters.codex.hold = true;
    const running = harness.core.send("Deliver the original objective");
    await until(() => !!harness.adapters.codex.sessions.at(-1)?.wait);
    await harness.core.pauseGoal();
    await running;
    expect(harness.core.goalStatus()?.status).toBe("paused");
    expect(harness.core.goalStatus()?.objective).toBe(
      "Deliver the original objective",
    );
    await Bun.sleep(30);
    expect(harness.turns).toHaveLength(1);
    harness.adapters.codex.hold = false;
    harness.handlers.codex = () => {
      harness.core.updateGoal(
        harness.core.main.id,
        "complete",
        "Verified after the user resumed the goal.",
      );
    };
    await harness.core.resumeGoal();
    expect(harness.core.goalStatus()?.objective).toBe(
      "Deliver the original objective",
    );
    expect(harness.core.goalStatus()?.status).toBe("complete");
    expect(harness.turns).toHaveLength(2);
    expect(harness.turns[1]!.prompt).toContain(
      "Deliver the original objective",
    );
    expect(harness.turns[1]!.prompt).toContain(
      "Resume the preserved CodeBun goal",
    );
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

for (const error of [
  new Error("Native execution failed"),
  new AuthenticationRequiredError("codex", "Codex"),
  new OutcomeUnknownError("The native action outcome is unknown"),
])
  test(`Goal pauses without replay after ${error.constructor.name}`, async () => {
    const harness = await setup();
    try {
      await harness.core.configure({ mode: "goal" });
      harness.handlers.codex = () => {
        throw error;
      };
      expect(await harness.core.send("Do not repeat external effects")).toBe(
        false,
      );
      expect(harness.core.goalStatus()?.objective).toBe(
        "Do not repeat external effects",
      );
      expect(harness.core.goalStatus()?.status).toBe("paused");
      await Bun.sleep(30);
      expect(harness.turns).toHaveLength(1);
      if (error instanceof AuthenticationRequiredError) {
        await harness.core.completeLogin("codex");
        await Bun.sleep(30);
        expect(harness.turns).toHaveLength(1);
        expect(harness.core.goalStatus()?.status).toBe("paused");
      }
      if (error instanceof OutcomeUnknownError)
        expect(harness.core.main.state).toBe("unknown");
    } finally {
      await harness.core.shutdown();
      await harness.cleanup();
    }
  });

test("a principal switch preserves and pauses Goal while the target waits for explicit resume", async () => {
  const harness = await setup();
  try {
    await harness.core.configure({ mode: "goal" });
    harness.adapters.codex.hold = true;
    const running = harness.core.send(
      "Keep this objective across native engines",
    );
    await until(() => !!harness.adapters.codex.sessions.at(-1)?.wait);
    const oldPrincipal = harness.core.main.id;
    await harness.core.switch("claude");
    await running;
    expect(harness.core.main.engine).toBe("claude");
    expect(harness.core.goalStatus()?.status).toBe("paused");
    expect(harness.core.goalStatus()?.objective).toBe(
      "Keep this objective across native engines",
    );
    expect(harness.adapters.claude.sessions.at(-1)!.prompts).toHaveLength(0);
    expect(() =>
      harness.core.updateGoal(
        oldPrincipal,
        "complete",
        "An old principal cannot finish it.",
      ),
    ).toThrow();
    harness.handlers.claude = () => {
      harness.core.updateGoal(
        harness.core.main.id,
        "complete",
        "The new principal verified the result.",
      );
    };
    await harness.core.resumeGoal();
    expect(harness.core.goalStatus()?.status).toBe("complete");
    expect(harness.turns.map((turn) => turn.engine)).toEqual([
      "codex",
      "claude",
    ]);
    expect(harness.turns[1]!.prompt).toContain(
      "Keep this objective across native engines",
    );
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("restart retains the Goal and pauses an active persisted record without automatic model dispatch", async () => {
  const harness = await setup();
  let restored: LocalCoordinator | undefined;
  try {
    await harness.core.configure({ mode: "goal" });
    harness.handlers.codex = () => {
      harness.core.updateGoal(
        harness.core.main.id,
        "blocked",
        "A temporary dependency needs attention.",
      );
    };
    await harness.core.send("An objective that survives process restart");
    const saved = harness.core.store.conversation(
      harness.core.conversation.id,
    )!;
    harness.core.store.saveConversation({
      ...saved,
      goal: { ...saved.goal!, status: "active" },
    });
    const conversation = harness.core.conversation.id;
    await harness.core.shutdown();
    const store = new Store(harness.path);
    store.saveConversation({
      ...saved,
      goal: { ...saved.goal!, status: "active" },
    });
    restored = createCoordinator(
      store,
      harness.workspace,
      harness.adapters,
      { resumeId: conversation },
    );
    expect(restored.goalStatus()?.objective).toBe(
      "An objective that survives process restart",
    );
    expect(restored.goalStatus()?.status).toBe("paused");
    expect(restored.goalStatus()?.turns).toBe(1);
    await Bun.sleep(30);
    expect(harness.turns).toHaveLength(1);
  } finally {
    await restored?.shutdown();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

function simulateBridgeStartup(adapter: ReturnType<typeof fakeAdapters>["claude"]) {
  const open = adapter.open.bind(adapter);
  let isOffline = true;
  adapter.open = async (options, sink) => {
    const session = await open(options, sink);
    let probes = 0;
    session.isGoalBridgeReady = async () => {
      if (isOffline) throw new Error("Disconnected");
      return ++probes >= 3;
    };
    return session;
  };
  return () => { isOffline = false; };
}

test.each(["Resume", "Continue"])("Claude %s reuses the saved session once after a failed Goal check and restart", async (command) => {
  const harness = await setup();
  let restored: LocalCoordinator | undefined;
  try {
    await harness.core.switch("claude");
    await harness.core.configure({ mode: "goal" });
    harness.handlers.claude = () => {
      harness.core.updateGoal(harness.core.main.id, "blocked", "Waiting for input");
    };
    await harness.core.send("Keep the original task");
    const nativeId = harness.core.main.session!.id;
    await harness.core.closePrincipalSession(harness.core.main);
    const restoreBridge = simulateBridgeStartup(harness.adapters.claude);
    expect(await harness.core.send("Continue")).toBeFalse();
    expect(harness.core.goalStatus()?.pauseReason).toBe(t("core.goalBridgeUnavailable"));
    const conversationId = harness.core.conversation.id;
    await harness.core.shutdown();
    restoreBridge();
    restored = createCoordinator(new Store(harness.path), harness.workspace, harness.adapters, { resumeId: conversationId });
    expect(harness.turns).toHaveLength(1);
    harness.handlers.claude = () => {
      restored!.updateGoal(restored!.main.id, "complete", "Verified after explicit resume");
    };
    if (command === "Resume") await restored.resumeGoal();
    else expect(await restored.send(command)).toBeTrue();
    expect(restored.goalStatus()).toMatchObject({ status: "complete", objective: "Keep the original task" });
    expect(harness.turns).toHaveLength(2);
    expect(harness.turns[1]!.options.resume).toBe(nativeId);
    expect(harness.turns[1]!.prompt).toContain(command === "Resume" ? "Resume the preserved CodeBun goal" : command);
  } finally {
    await restored?.shutdown();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("Goal MCP requires the current principal, explicit evidence and settled delegates", async () => {
  const harness = await setup();
  const server = new ControlServer(harness.core, {
    command: process.execPath,
    args: [],
  });
  try {
    await server.start();
    const withoutGoal = harness.core.bridgeFor!(harness.core.main);
    expect(await invoke(withoutGoal, "get_goal")).toBeNull();
    await harness.core.configure({ mode: "goal" });
    harness.adapters.codex.hold = true;
    const running = harness.core.send("A principal-owned objective");
    await until(() => !!harness.adapters.codex.sessions.at(-1)?.wait);
    const principal = harness.core.bridgeFor!(harness.core.main);
    expect((await invoke(principal, "get_goal")).objective).toBe(
      "A principal-owned objective",
    );
    await expect(
      invoke(principal, "update_goal", { status: "complete", evidence: "   " }),
    ).rejects.toThrow();
    await expect(
      invoke(principal, "update_goal", {
        status: "paused",
        evidence: "Wrong status",
      }),
    ).rejects.toThrow();
    harness.adapters.antigravity.hold = true;
    const task = await harness.core.spawn(harness.core.main.id, {
      engine: "antigravity",
      prompt: "Verify an independent part",
    });
    await until(() => !!harness.adapters.antigravity.sessions[0]?.wait);
    const delegate = harness.core.bridgeFor!(harness.core.actor(task.id));
    await expect(invoke(delegate, "get_goal")).rejects.toThrow(/principal/i);
    await expect(
      invoke(delegate, "update_goal", {
        status: "complete",
        evidence: "Delegate cannot finish the parent objective.",
      }),
    ).rejects.toThrow(/principal/i);
    await expect(
      invoke(principal, "update_goal", {
        status: "complete",
        evidence: "Delegate has not settled yet.",
      }),
    ).rejects.toThrow();
    expect(harness.core.goalStatus()?.status).toBe("active");
    expect(
      harness.adapters.antigravity.sessions[0]!.options.instructions,
    ).not.toContain("A principal-owned objective");
    expect(harness.core.context(harness.core.actor(task.id))).not.toContain(
      "A principal-owned objective",
    );
    harness.adapters.antigravity.sessions[0]!.wait!.resolve({
      text: "Independent verification complete",
      status: "completed",
    });
    await until(
      () =>
        harness.core.tasks.find((candidate) => candidate.id === task.id)
          ?.state === "completed",
    );
    await invoke(principal, "update_goal", {
      status: "blocked",
      evidence: "The user must supply the missing input.",
    });
    await harness.core.stopMain();
    await running;
    expect(harness.core.goalStatus()?.status).toBe("blocked");
    await harness.core.switch("claude");
    await expect(invoke(principal, "get_goal")).rejects.toThrow(/anterior/i);
    await expect(
      invoke(principal, "update_goal", {
        status: "complete",
        evidence: "Superseded",
      }),
    ).rejects.toThrow(/anterior/i);
  } finally {
    await harness.core.shutdown();
    await server.close();
    await harness.cleanup();
  }
});

test("Plan requests planning sessions and rejects editing delegation and incorporation", async () => {
  const harness = await setup();
  try {
    await harness.core.configure({ mode: "plan" });
    expect(harness.adapters.codex.sessions).toHaveLength(0);
    await expect(
      harness.core.spawn(harness.core.main.id, {
        prompt: "Try to edit",
        editing: true,
      }),
    ).rejects.toThrow(/plan/i);
    await expect(
      harness.core.apply(harness.core.main.id, "unknown-task", "revision"),
    ).rejects.toThrow(/plan/i);
    const analysis = await harness.core.spawn(harness.core.main.id, {
      prompt: "Only analyse the files",
    });
    await until(
      () =>
        harness.core.tasks.find((task) => task.id === analysis.id)?.state ===
        "completed",
    );
    expect(harness.adapters.codex.sessions.at(-1)!.options.mode).toBe("plan");
    await harness.core.send("Explain the proposed implementation");
    expect(harness.adapters.codex.sessions.at(-1)!.options.mode).toBe("plan");
    expect(harness.core.goalStatus()).toBeUndefined();
    expect(
      harness.turns.filter(
        (turn) => turn.options.actorId === harness.core.main.id,
      ),
    ).toHaveLength(1);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("setGoalSteps validates titles and statuses while preserving Goal identity", () => {
  const goal = startGoal(
    "Implement multi-step feature",
    new Date("2026-01-01T00:00:00.000Z"),
  );
  expect(() => setGoalSteps(goal, [])).toThrow();
  expect(() =>
    setGoalSteps(goal, [{ title: "  ", status: "pending" }]),
  ).toThrow();
  const updated = setGoalSteps(goal, [
    { title: "Clarify scope", status: "done" },
    {
      id: "impl",
      title: "Write implementation",
      status: "in_progress",
      note: "Working on API",
    },
    { title: "Run tests", status: "pending" },
  ]);
  expect(updated.readinessChecked).toBe(true);
  expect(updated.steps).toEqual([
    { id: "step-1", title: "Clarify scope", status: "done" },
    {
      id: "impl",
      title: "Write implementation",
      status: "in_progress",
      note: "Working on API",
    },
    { id: "step-3", title: "Run tests", status: "pending" },
  ]);
  expect(finishGoal(updated, "complete", "bun test -> pass").status).toBe(
    "complete",
  );
});

test("Goal updates steps via MCP, pauses on loop without work/question, and starts new objective in Goal mode", async () => {
  const harness = await setup();
  const server = new ControlServer(harness.core, {
    command: process.execPath,
    args: [],
  });
  try {
    await server.start();
    await harness.core.configure({ mode: "goal" });
    const principal = harness.core.bridgeFor!(harness.core.main);

    expect(await harness.core.send("Ambiguous objective")).toBe(true);
    expect(harness.turns).toHaveLength(2);
    expect(harness.core.goalStatus()?.status).toBe("paused");
    expect(harness.core.conversation.mode).toBe("goal");

    await harness.core.clearGoalForNew();
    expect(harness.core.goalStatus()).toBeUndefined();
    expect(harness.core.conversation.mode).toBe("goal");

    harness.handlers.codex = async () => {
      const bridge = harness.core.bridgeFor!(harness.core.main);
      if (harness.turns.length === 3) {
        await invoke(bridge, "update_goal_steps", {
          steps: [
            { id: "s1", title: "Inspect", status: "done" },
            { id: "s2", title: "Build", status: "in_progress" },
          ],
        });
      } else if (harness.turns.length === 4) {
        await invoke(bridge, "update_goal_steps", {
          steps: [
            { id: "s1", title: "Inspect", status: "done" },
            { id: "s2", title: "Build", status: "done" },
          ],
        });
        await invoke(bridge, "update_goal", {
          status: "complete",
          evidence: "Steps done and verified.",
        });
      }
    };
    expect(await harness.core.send("Structured objective")).toBe(true);
    expect(harness.turns).toHaveLength(4);
    expect(harness.core.goalStatus()?.status).toBe("complete");
    expect(harness.core.goalStatus()?.steps?.map((s) => s.status)).toEqual([
      "done",
      "done",
    ]);
    expect((await invoke(principal, "get_goal"))?.status).toBe("complete");
    await harness.core.switch("claude");
    await expect(invoke(principal, "get_goal")).rejects.toThrow(/anterior/i);
  } finally {
    await harness.core.shutdown();
    await server.close();
    await harness.cleanup();
  }
});

test("ask_user pauses actor in waiting state until answered and returns structured answers", async () => {
  const harness = await setup();
  const server = new ControlServer(harness.core, {
    command: process.execPath,
    args: [],
  });
  try {
    await server.start();
    harness.adapters.codex.hold = true;
    const sending = harness.core.send("Ask before starting");
    await until(() => !!harness.adapters.codex.sessions.at(-1)?.wait);
    const bridge = harness.core.bridgeFor!(harness.core.main);
    const asked = invoke(bridge, "ask_user", {
      title: "Architecture preference",
      questions: [
        {
          question: "Which storage layer?",
          header: "Storage",
          options: ["SQLite", "Postgres"],
          descriptions: ["Embedded local database", "External server"],
          previews: [{ kind: "markdown", content: "One file" }, { kind: "list" }],
          previewItems: [{ title: "Provision the server" }],
        },
      ],
    });
    await until(() => harness.core.permissions.length === 1);
    expect(harness.core.main.state).toBe("waiting");
    const pending = harness.core.permissions[0]!;
    expect(pending.questions?.[0]?.descriptions).toEqual([
      "Embedded local database",
      "External server",
    ]);
    expect(pending.questions?.[0]).toMatchObject({
      previews: [{ kind: "markdown", content: "One file" }, { kind: "list" }],
      previewItems: [{ title: "Provision the server" }],
    });
    harness.core.answer(pending.id, {
      allow: true,
      answers: { "Which storage layer?": "SQLite" },
      notes: { "Which storage layer?": "Encrypt the file" },
    });
    const reply = await asked;
    expect(reply).toEqual({
      answered: true,
      answers: { "Which storage layer?": "SQLite" },
      notes: { "Which storage layer?": "Encrypt the file" },
    });
    harness.adapters.codex.sessions
      .at(-1)!
      .wait!.resolve({ text: "Proceeding with SQLite", status: "completed" });
    await sending;
  } finally {
    await harness.core.shutdown();
    await server.close();
    await harness.cleanup();
  }
});

test("a plan proposal is consumed before the running turn stops, so the phone cannot decide it again", async () => {
  const harness = await setup();
  const running = Promise.withResolvers<void>();
  try {
    await harness.core.configure({ mode: "plan" });
    harness.handlers.codex = () => running.promise;
    const turn = harness.core.send("Plan the refactor");
    await until(() => harness.turns.length === 1);
    harness.core.proposePlanExit(harness.core.main.id, {
      summary: "Refactor storage.",
      recommendedMode: "auto",
    });
    const deciding = harness.core.applyPlanDecision({
      proposalId: harness.core.planProposal!.id,
      mode: "auto",
      execute: false,
    });
    expect(harness.core.planProposal).toBeUndefined();
    running.resolve();
    await Promise.all([turn, deciding]);
  } finally {
    running.resolve();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a plan proposal refuses a stale decision, another folder, and survives a failed stop", async () => {
  const harness = await setup();
  try {
    await harness.core.configure({ mode: "plan" });
    const propose = (summary: string) =>
      harness.core.proposePlanExit(harness.core.main.id, {
        summary,
        recommendedMode: "auto",
      });
    const stale = propose("First plan.");
    const proposal = propose("Second plan.");
    await expect(
      harness.core.applyPlanDecision({ proposalId: stale.id, mode: "auto" }),
    ).rejects.toThrow(t("goal.planDecided"));
    expect(harness.core.planProposal).toEqual(proposal);

    harness.core.planProposal = { ...proposal, rootId: "another-folder" };
    await expect(
      harness.core.applyPlanDecision({ proposalId: proposal.id, mode: "auto" }),
    ).rejects.toThrow(t("goal.planFromAnotherFolder"));
    expect(harness.core.conversation.mode).toBe("plan");

    harness.core.planProposal = proposal;
    const configure = harness.core.configure;
    harness.core.configure = async () => {
      throw new Error("cannot switch");
    };
    await expect(
      harness.core.applyPlanDecision({ proposalId: proposal.id, mode: "auto" }),
    ).rejects.toThrow("cannot switch");
    harness.core.configure = configure;
    expect(harness.core.planProposal).toEqual(proposal);
    expect(harness.turns).toHaveLength(0);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("Plan mode exit_plan_mode proposes transition and applyPlanDecision launches Auto or Goal", async () => {
  const harness = await setup();
  const server = new ControlServer(harness.core, {
    command: process.execPath,
    args: [],
  });
  try {
    await server.start();
    await harness.core.configure({ mode: "plan" });
    harness.handlers.codex = async () => {
      if (harness.turns.length === 1) {
        const bridge = harness.core.bridgeFor!(harness.core.main);
        await invoke(bridge, "exit_plan_mode", {
          summary: "Refactor storage and add unit tests.",
          recommended_mode: "goal",
          goal_objective: "Ship storage refactor",
          steps: [{ title: "Migrate schema", status: "pending" }],
        });
      } else if (harness.turns.length >= 2) {
        harness.core.updateGoal(
          harness.core.main.id,
          "complete",
          "Approved plan executed.",
        );
      }
    };
    await harness.core.send("Plan the refactor");
    expect(harness.core.planProposal).toMatchObject({
      summary: "Refactor storage and add unit tests.",
      recommendedMode: "goal",
      goalObjective: "Ship storage refactor",
    });
    await harness.core.applyPlanDecision({
      proposalId: harness.core.planProposal!.id,
      mode: "goal",
      execute: true,
    });
    expect(harness.core.conversation.mode).toBe("goal");
    expect(harness.core.planProposal).toBeUndefined();
    expect(harness.core.goalStatus()).toMatchObject({
      objective: "Ship storage refactor",
      status: "complete",
    });
  } finally {
    await harness.core.shutdown();
    await server.close();
    await harness.cleanup();
  }
});

test("Goal pauses after repeated control reads and failed updates without crediting tool traffic as progress", async () => {
  const harness = await setup();
  const { describeCodexItem } = await import("../src/adapters/engines/tool-activity");
  try {
    await harness.core.configure({ mode: "goal" });
    harness.handlers.codex = () => {
      const sink = harness.adapters.codex.sessions.at(-1)!.sink;
      for (const tool of ["get_goal", "update_goal"]) {
        const activity = describeCodexItem({ type: "mcpToolCall", server: "codebun", tool })!;
        const toolId = tool + harness.turns.length;
        sink.emit({ ...activity, id: toolId, type: "tool", state: "running" });
        sink.emit({ id: toolId, type: "tool", title: "", state: tool === "get_goal" ? "completed" : "failed" });
      }
      if (harness.turns.length > 3) throw new Error("Goal kept looping");
    };
    await harness.core.send("Wait for unavailable control");
    expect(harness.turns).toHaveLength(2);
    expect(harness.core.goalStatus()?.status).toBe("paused");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("Goal credits a changed checklist once and pauses when identical steps repeat", async () => {
  const harness = await setup();
  try {
    await harness.core.configure({ mode: "goal" });
    harness.handlers.codex = () => {
      if (harness.turns.length > 4) throw new Error("Goal kept looping");
      harness.core.updateGoalSteps(harness.core.main.id, [{ title: "Review", status: "in_progress" }]);
    };
    await harness.core.send("Keep the same checklist");
    expect(harness.turns).toHaveLength(3);
    expect(harness.core.goalStatus()?.status).toBe("paused");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("Goal keeps a slow starting bridge alive beyond the second probe and dispatches once", async () => {
  const harness = await setup();
  const adapter = harness.adapters.codex;
  const open = adapter.open.bind(adapter);
  adapter.open = async (options, sink) => {
    const session = await open(options, sink);
    let probes = 0;
    session.isGoalBridgeReady = async () => ++probes >= 3;
    return session;
  };
  try {
    await harness.core.configure({ mode: "goal" });
    harness.handlers.codex = () => {
      harness.core.updateGoal(harness.core.main.id, "complete", "Verified after startup");
    };
    expect(await harness.core.send("Wait for the bridge")).toBeTrue();
    expect(adapter.sessions).toHaveLength(1);
    expect(harness.turns).toHaveLength(1);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

for (const recovers of [false, true]) {
  test("Goal reconnects only before dispatch and " + (recovers ? "delivers once" : "pauses without sending"), async () => {
    const harness = await setup();
    const adapter = harness.adapters.codex;
    const open = adapter.open.bind(adapter);
    adapter.open = async (options, sink) => {
      const session = await open(options, sink);
      const isSecond = adapter.sessions.length === 2;
      session.isGoalBridgeReady = async () => {
        if (!isSecond || !recovers) throw new Error("Disconnected");
        return true;
      };
      return session;
    };
    try {
      await harness.core.configure({ mode: "goal" });
      harness.handlers.codex = () => {
        harness.core.updateGoal(harness.core.main.id, "complete", "Verified in the test");
      };
      expect(await harness.core.send("Run once")).toBe(recovers);
      expect(adapter.sessions).toHaveLength(2);
      expect(harness.turns).toHaveLength(recovers ? 1 : 0);
      expect(harness.core.goalStatus()?.status).toBe(recovers ? "complete" : "paused");
      if (!recovers) expect(harness.core.goalStatus()?.pauseReason).toBe(t("core.goalBridgeUnavailable"));
    } finally {
      await harness.core.shutdown();
      await harness.cleanup();
    }
  });
}

test("stopping the principal during the MCP readiness check prevents dispatch and recovery", async () => {
  const harness = await setup();
  const adapter = harness.adapters.codex;
  const open = adapter.open.bind(adapter);
  const readiness = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  adapter.open = async (options, sink) => {
    const session = await open(options, sink);
    session.isGoalBridgeReady = () => {
      started.resolve();
      return readiness.promise;
    };
    return session;
  };
  try {
    await harness.core.configure({ mode: "goal" });
    const running = harness.core.send("Stop during preparation");
    await started.promise;
    const stopping = harness.core.stopMain();
    readiness.resolve(true);
    await stopping;
    expect(await running).toBeFalse();
    expect(adapter.sessions).toHaveLength(1);
    expect(harness.turns).toHaveLength(0);
    expect(harness.core.goalStatus()?.status).toBe("paused");
  } finally {
    readiness.resolve(false);
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
