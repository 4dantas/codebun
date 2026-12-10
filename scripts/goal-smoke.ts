import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createCoordinator } from "../src/composition/local-coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { nativeAdapters } from "../src/adapters/engines";
import { ControlServer } from "../src/adapters/mcp/control";
if (!process.argv.includes("--live"))
  throw new Error("Use --live para o teste curto com quota nativa.");
const directory = await mkdtemp(join(tmpdir(), "codebun-goal-smoke-"));
const core = createCoordinator(
  new Store(join(directory, "state/db")),
  await loadWorkspace(directory),
  nativeAdapters(),
);
const server = new ControlServer(core, {
  command: process.execPath,
  args: [resolve("src/cli.ts")],
});
let timer: ReturnType<typeof setTimeout> | undefined;
core.on("change", () => {
  for (const permission of [...core.permissions]) {
    console.log(
      JSON.stringify({
        permission: {
          title: permission.title,
          detail: permission.detail.slice(0, 1500),
        },
      }),
    );
    const codebun = /codebun|(?:get|update)_goal/i.test(
      permission.detail + " " + permission.title,
    );
    const answers = Object.fromEntries(
      (permission.questions || []).map((question) => [
        question.question,
        question.options?.find((option) =>
          /allow|permit|accept|yes|aprovar/i.test(option),
        ) || "yes",
      ]),
    );
    core.answer(permission.id, { allow: codebun, answers, text: "yes" });
  }
});

try {
  await server.start();
  await core.configure({ mode: "goal" });
  const models = await core.modelOptions();
  const fast = models.find((model) => /luna/i.test(model.id)) || models[0];
  if (fast)
    await core.configure({
      model: fast.id,
      effort: fast.efforts.includes("medium") ? "medium" : fast.defaultEffort,
    });
  console.log(
    JSON.stringify({ mcp: await core.main.session?.inspect?.("mcp") }),
  );
  timer = setTimeout(() => {
    void core.pauseGoal();
  }, 60000);
  await core.send(
    "Read-only CodeBun Goal integration check. Do not edit files or run shell tools. Use the CodeBun MCP get_goal tool to inspect this objective, then call the CodeBun MCP update_goal tool with status complete and evidence CODEBUN_GOAL_OK. That MCP receipt is the only output required for this check. Do not use provider-specific goal tools.",
  );
  console.log(
    JSON.stringify({
      engine: core.main.engine,
      model: core.selectedModel()?.id,
      goal: core.goalStatus(),
      state: core.main.state,
    }),
  );
  if (
    core.goalStatus()?.status !== "complete" ||
    core.goalStatus()?.evidence !== "CODEBUN_GOAL_OK"
  ) {
    console.error(
      JSON.stringify({
        messages: core.messages().map(({ role, text }) => ({ role, text })),
        tools: [...core.tools.values()],
        notice: core.notice,
      }),
    );
    process.exitCode = 1;
  }
} finally {
  clearTimeout(timer);
  await core.shutdown();
  await server.close();
  await rm(directory, { recursive: true, force: true });
}
