import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createCoordinator } from "../src/composition/local-coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { nativeAdapters } from "../src/adapters/engines";
import { ControlServer } from "../src/adapters/mcp/control";
const dir = await mkdtemp(join(tmpdir(), "codebun-live-team-"));
const core = createCoordinator(
  new Store(join(dir, "state/db")),
  await loadWorkspace(dir),
  nativeAdapters(),
);
core.conversation.mode = "plan";
const server = new ControlServer(core, {
  command: process.execPath,
  args: [resolve("src/cli.ts")],
});
await server.start();
core.on("change", () => {
  for (const permission of core.permissions) {
    const answers = Object.fromEntries(
      (permission.questions || []).map((question) => [
        question.question,
        question.options?.find((option) => /accept|allow|permit|aprovar/i.test(option)) || "",
      ]),
    );
    core.answer(permission.id, { allow: true, answers });
  }
});
try {
  await core.send(
    "This is a read-only integration test. Use the CodeBun MCP spawn_agent tool to delegate to engine antigravity, editing false, fresh true, prompt: Reply with exactly CHILD_OK; do not use tools. Then wait_agent for the task result. When it completes, reply exactly CODEBUN_TEAM_OK. Do not use other tools or modify any files.",
  );
  console.log(
    JSON.stringify({
      principal: core.main.state,
      tasks: core.tasks.map((task) => ({
        engine: task.engine,
        state: task.state,
        result: task.result,
        error: task.error,
      })),
      reply: core
        .messages()
        .filter((message) => message.role === "assistant")
        .at(-1)?.text,
      notice: core.notice,
    }),
  );
  if (
    !core.tasks.some(
      (task) => task.engine === "antigravity" && task.state === "completed",
    )
  )
    process.exitCode = 1;
  await core.switch("antigravity");
  await core.send(
    "Which exact final reply did the previous principal provide? Answer only that string from the CodeBun handoff. Do not use tools.",
  );
  console.log(
    JSON.stringify({
      handoffEngine: core.main.engine,
      reply: core
        .messages()
        .filter((message) => message.role === "assistant")
        .at(-1)?.text,
    }),
  );
} finally {
  await core.shutdown();
  await server.close();
  await rm(dir, { recursive: true, force: true });
}
