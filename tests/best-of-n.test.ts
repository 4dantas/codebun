import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  extractTestReport,
  groupComparisons,
  normalizeGroup,
  parseBestOfN,
  patchStats,
} from "../src/application/best-of-n";
import { ControlServer, controlRequest } from "../src/adapters/mcp/control";
import { Store } from "../src/adapters/storage/store";
import { runLocalCommand as command } from "../src/composition/local-commands";
import { commandSuggestions } from "../src/presentation/commands/slash-commands";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "./helpers";

test("parseBestOfN parses engine and optional model pairs and rejects malformed commands", () => {
  expect(
    parseBestOfN(
      "/best-of-n codex:gpt-5.5-codex,claude:claude-opus-5-5,antigravity Corrigir cálculo do frete\ncom testes",
    ),
  ).toEqual({
    choices: [
      { engine: "codex", model: "gpt-5.5-codex" },
      { engine: "claude", model: "claude-opus-5-5" },
      { engine: "antigravity" },
    ],
    prompt: "Corrigir cálculo do frete\ncom testes",
  });

  expect(parseBestOfN("claude:sonnet,claude:opus Refatorar parser")).toEqual({
    choices: [
      { engine: "claude", model: "sonnet" },
      { engine: "claude", model: "opus" },
    ],
    prompt: "Refatorar parser",
  });

  expect(commandSuggestions("/best-").map((item) => item.name)).toEqual([
    "/best-of-n",
  ]);

  for (const invalid of [
    "",
    "/best-of-n",
    "/best-of-n codex,claude",
    "/best-of-n codex Tarefa de um modelo só",
    "/best-of-n codex:,claude Tarefa com modelo vazio",
    "/best-of-n codex,,claude Tarefa com item vazio",
    "/best-of-n invalido,claude Tarefa com engine desconhecido",
  ]) {
    expect(() => parseBestOfN(invalid)).toThrow();
  }

  expect(normalizeGroup("  grp-1  ")).toBe("grp-1");
  expect(() => normalizeGroup("   ")).toThrow();
  expect(() => normalizeGroup("bad\nline")).toThrow();
});

test("patchStats and extractTestReport summarize participant diffs and test outcomes", () => {
  const samplePatch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,3 @@",
    " const x = 1;",
    "-const y = 2;",
    "+const y = 3;",
    "+const z = 4;",
    "diff --git a/src/b.ts b/src/b.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/b.ts",
    "@@ -0,0 +1 @@",
    "+export const b = true;",
  ].join("\n");

  expect(patchStats(samplePatch)).toEqual({
    filesChanged: 2,
    linesAdded: 3,
    linesRemoved: 1,
  });
  expect(patchStats("")).toEqual({
    filesChanged: 0,
    linesAdded: 0,
    linesRemoved: 0,
  });

  expect(
    extractTestReport(
      "Alterei o cálculo.\n- `bun test tests/cart` → 12 pass, 0 fail",
    ),
  ).toBe("`bun test tests/cart` → 12 pass, 0 fail");
  expect(extractTestReport("Resumo simples sem comando.")).toBe(
    "Resumo simples sem comando.",
  );
  expect(extractTestReport("   ")).toBeUndefined();
});

test("/best-of-n spawns N editing tasks with the same group and prompt and respects maxActors", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  adapters.codex.hold = true;
  adapters.claude.hold = true;
  adapters.antigravity.hold = true;
  const store = new Store(join(sandbox.directory, "state/db"));
  const core = createCoordinator(
    store,
    await loadWorkspace(sandbox.repo),
    adapters,
    undefined,
    2,
  );
  const ui = {
    modal: () => {},
    selectTask: () => {},
    open: async () => {},
    quit: async () => {},
    login: async () => {},
    files: () => {},
  };
  try {
    await command(
      core,
      "/best-of-n codex:gpt-5.5-codex,claude:claude-opus-5-5,antigravity:gemini-4-argon Implementar frete grátis",
      ui,
    );
    expect(core.tasks).toHaveLength(3);
    const group = core.tasks[0]!.group;
    expect(group).toBeTruthy();
    for (const task of core.tasks) {
      expect(task.group).toBe(group);
      expect(task.prompt).toBe("Implementar frete grátis");
      expect(task.editing).toBe(true);
    }
    expect(core.tasks.map((task) => [task.engine, task.model])).toEqual([
      ["codex", "gpt-5.5-codex"],
      ["claude", "claude-opus-5-5"],
      ["antigravity", "gemini-4-argon"],
    ]);

    const byEngine = () =>
      (["codex", "claude", "antigravity"] as const).map(
        (engine) => core.tasks.find((task) => task.engine === engine && task.group)!.state,
      );

    await until(() => !!adapters.codex.sessions[0]?.wait);
    expect(byEngine()).toEqual([
      "running",
      "queued",
      "queued",
    ]);
    expect(adapters.claude.sessions).toHaveLength(0);
    expect(adapters.antigravity.sessions).toHaveLength(0);

    adapters.codex.sessions[0]!.wait!.resolve({
      text: "codex: `bun test` 4 pass",
      status: "completed",
    });
    await until(() => !!adapters.claude.sessions[0]?.wait);
    expect(byEngine()).toEqual([
      "completed",
      "running",
      "queued",
    ]);

    adapters.claude.sessions[0]!.wait!.resolve({
      text: "claude: `bun test` 5 pass",
      status: "completed",
    });
    await until(() => !!adapters.antigravity.sessions[0]?.wait);
    expect(byEngine()).toEqual([
      "completed",
      "completed",
      "running",
    ]);

    adapters.antigravity.sessions[0]!.wait!.resolve({
      text: "antigravity: `bun test` 6 pass",
      status: "completed",
    });
    await until(() =>
      core.tasks.filter((task) => task.group).every((task) => task.state === "completed"),
    );
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("choosing a winner incorporates only its changes, marks the other participants as discarded and exposes metrics", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  adapters.codex.hold = true;
  adapters.claude.hold = true;
  adapters.antigravity.hold = true;
  const store = new Store(join(sandbox.directory, "state/db"));
  const core = createCoordinator(
    store,
    await loadWorkspace(sandbox.repo),
    adapters,
    undefined,
    4,
  );
  try {
    const { group, tasks } = await core.compare(
      [
        { engine: "codex", model: "gpt-5.5-codex" },
        { engine: "claude", model: "claude-opus-5-5" },
        { engine: "antigravity", model: "gemini-4-argon" },
      ],
      "Adicionar cabeçalho no main.txt",
    );
    expect(tasks).toHaveLength(3);
    await until(
      () =>
        !!adapters.codex.sessions[0]?.wait &&
        !!adapters.claude.sessions[0]?.wait &&
        !!adapters.antigravity.sessions[0]?.wait,
    );

    const codexSession = adapters.codex.sessions[0]!;
    await writeFile(
      join(codexSession.options.cwd, "main.txt"),
      "codex-line\nsecond\nthird\n",
    );
    codexSession.sink.emit({
      type: "usage",
      usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.05 },
    });
    codexSession.wait!.resolve({
      text: "Feito no codex.\n`bun test` → 8 pass, 0 fail",
      status: "completed",
    });

    const claudeSession = adapters.claude.sessions[0]!;
    await writeFile(
      join(claudeSession.options.cwd, "main.txt"),
      "claude-winner\nsecond\nthird\n",
    );
    await writeFile(
      join(claudeSession.options.cwd, "extra.txt"),
      "winner-extra\n",
    );
    claudeSession.sink.emit({
      type: "usage",
      usage: { inputTokens: 1500, outputTokens: 400, costUsd: 0.12 },
    });
    claudeSession.wait!.resolve({
      text: "Feito no claude.\n`bun test` → 10 pass, 0 fail",
      status: "completed",
    });

    const agySession = adapters.antigravity.sessions[0]!;
    await writeFile(
      join(agySession.options.cwd, "main.txt"),
      "agy-line\nsecond\nthird\n",
    );
    agySession.sink.emit({
      type: "usage",
      usage: { inputTokens: 800, outputTokens: 150, costUsd: 0.03 },
    });
    agySession.wait!.resolve({
      text: "Feito no antigravity.\n`bun test` → 7 pass, 1 fail",
      status: "completed",
    });

    await until(() =>
      core.tasks.filter((task) => task.group).every(
        (task) => task.state === "completed" && !!task.changeSet?.resultCommit,
      ),
    );

    const beforeChoice = groupComparisons(core.tasks, core.usage);
    expect(beforeChoice).toHaveLength(1);
    expect(beforeChoice[0]!.group).toBe(group);
    expect(beforeChoice[0]!.winnerId).toBeUndefined();
    const claudeView = beforeChoice[0]!.participants.find(
      (participant) => participant.engine === "claude",
    )!;
    expect(claudeView).toMatchObject({
      engine: "claude",
      model: "claude-opus-5-5",
      state: "completed",
      status: "pending",
      tokens: 1900,
      costUsd: 0.12,
      filesChanged: 2,
      linesAdded: 2,
      linesRemoved: 1,
      testReport: "`bun test` → 10 pass, 0 fail",
      canChoose: true,
    });
    expect(claudeView.durationMs).toBeGreaterThanOrEqual(0);

    await until(() => core.tasks.filter(task => task.review && task.state === "running").length === 3);
    for (const adapter of Object.values(adapters))
      for (const session of adapter.sessions.slice(1))
        session.wait?.resolve({ text: '{"findings":[]}', status: "completed" });
    await until(() => core.latestReview(claudeView.task.id)?.state === "completed");
    const applied = await core.choose(claudeView.task.id);
    expect(applied.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      "claude-winner\nsecond\nthird\n",
    );
    expect(await readFile(join(sandbox.repo, "extra.txt"), "utf8")).toBe(
      "winner-extra\n",
    );

    const afterChoice = groupComparisons(core.tasks, core.usage)[0]!;
    expect(afterChoice.winnerId).toBe(claudeView.task.id);
    for (const participant of afterChoice.participants) {
      expect(participant.canChoose).toBe(false);
      if (participant.task.id === claudeView.task.id) {
        expect(participant.status).toBe("applied");
      } else {
        expect(participant.status).toBe("discarded");
        expect(participant.task.discarded).toBe(true);
        expect(participant.task.changeSet?.status).toBe("discarded");
      }
    }

    const codexTask = core.tasks.find((task) => task.engine === "codex" && task.group)!;
    await expect(core.choose(codexTask.id)).rejects.toThrow("descartada");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      "claude-winner\nsecond\nthird\n",
    );
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("principal can start, list and apply a best-of-N comparison through MCP tools with divergence detection", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  adapters.codex.hold = true;
  adapters.claude.hold = true;
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
    undefined,
    4,
  );
  core.setReviewDeliveries(false);
  const server = new ControlServer(core, {
    command: process.execPath,
    args: [resolve("src/cli.ts")],
  });
  const saved = {
    socket: process.env.CODEBUN_CONTROL_SOCKET,
    token: process.env.CODEBUN_CONTROL_TOKEN,
  };
  try {
    await server.start();
    const bridge = core.bridgeFor!(core.main);
    process.env.CODEBUN_CONTROL_SOCKET = bridge.env.CODEBUN_CONTROL_SOCKET;
    process.env.CODEBUN_CONTROL_TOKEN = bridge.env.CODEBUN_CONTROL_TOKEN;

    const first = await controlRequest("spawn_agent", {
      engine: "codex",
      model: "gpt-5.5-codex",
      prompt: "Otimizar consulta",
      editing: true,
      group: "mcp-cmp",
    });
    const second = await controlRequest("spawn_agent", {
      engine: "claude",
      model: "claude-opus-5-5",
      prompt: "Otimizar consulta",
      editing: true,
      group: "mcp-cmp",
    });
    await until(
      () =>
        !!adapters.codex.sessions[0]?.wait &&
        !!adapters.claude.sessions[0]?.wait,
    );

    await writeFile(
      join(adapters.codex.sessions[0]!.options.cwd, "main.txt"),
      "codex-mcp\nsecond\nthird\n",
    );
    adapters.codex.sessions[0]!.wait!.resolve({
      text: "codex ok",
      status: "completed",
    });

    await writeFile(
      join(adapters.claude.sessions[0]!.options.cwd, "main.txt"),
      "claude-mcp\nsecond\nthird\n",
    );
    adapters.claude.sessions[0]!.wait!.resolve({
      text: "claude ok",
      status: "completed",
    });

    await until(() =>
      core.tasks.filter((task) => task.group).every((task) => !!task.changeSet?.resultCommit),
    );

    const listed = await controlRequest("list_agents", { group: "mcp-cmp" });
    expect(listed.tasks.map((task: any) => task.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(listed.tasks.every((task: any) => task.group === "mcp-cmp")).toBe(
      true,
    );

    await writeFile(join(sandbox.repo, "main.txt"), "user-conflict\nsecond\nthird\n");
    const review = await controlRequest("review_changes", {
      task_id: first.id,
    });
    const conflicted = await controlRequest("apply_changes", {
      task_id: first.id,
      revision: review.revision,
    });
    expect(conflicted.status).toBe("conflict");
    expect(
      core.tasks.find((task) => task.id === second.id)?.changeSet?.status,
    ).toBe("pending");

    await writeFile(join(sandbox.repo, "main.txt"), "first\nsecond\nthird\n");
    const secondReview = await controlRequest("review_changes", {
      task_id: second.id,
    });
    const applied = await controlRequest("apply_changes", {
      task_id: second.id,
      revision: secondReview.revision,
    });
    expect(applied.status).toBe("applied");
    expect(await readFile(join(sandbox.repo, "main.txt"), "utf8")).toBe(
      "claude-mcp\nsecond\nthird\n",
    );
    expect(
      core.tasks.find((task) => task.id === first.id)?.changeSet?.status,
    ).toBe("discarded");
  } finally {
    if (saved.socket === undefined) delete process.env.CODEBUN_CONTROL_SOCKET;
    else process.env.CODEBUN_CONTROL_SOCKET = saved.socket;
    if (saved.token === undefined) delete process.env.CODEBUN_CONTROL_TOKEN;
    else process.env.CODEBUN_CONTROL_TOKEN = saved.token;
    await core.shutdown();
    await server.close();
    await sandbox.cleanup();
  }
});
