import { expect, test } from "bun:test";
import { join } from "node:path";
import { createCoordinator } from "../src/composition/local-coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "./helpers";

async function openedInstructions(workspaceId?: string) {
  const harness = await fixture();
  const workspace = await loadWorkspace(harness.repo);
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(harness.directory, "scope/db")),
    workspaceId ? { ...workspace, id: workspaceId } : workspace,
    adapters,
  );
  try {
    await core.send("EARLIER_REQUEST");
    await core.switch("claude", { mode: "plan" });
    await core.send("Next request");
    await core.spawn(core.main.id, { prompt: "Look around", engine: "antigravity" });
    await until(() => !!adapters.antigravity.sessions[0]?.prompts.length);
    return {
      principal: adapters.codex.sessions[0]!.options.instructions!,
      planning: adapters.claude.sessions[0]!.options.instructions!,
      handoff: adapters.claude.sessions[0]!.prompts[0]!,
      delegate: adapters.antigravity.sessions[0]!.options.instructions!,
    };
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
}

test("an independent conversation is scoped to the machine without presuming a project", async () => {
  const opened = await openedInstructions("machine");
  for (const text of [opened.principal, opened.delegate]) {
    expect(text).toContain("independent conversation");
    expect(text).toContain("other paths on this machine");
    expect(text).toContain("user memory stays global");
    expect(text).toContain("spawn_agent");
    expect(text).not.toContain("Workspace roots are distinct projects");
    expect(text).not.toContain("Parent project instructions");
    expect(text).not.toContain("inside a workspace folder");
  }
  expect(opened.planning).not.toContain("make the edits yourself");
  expect(opened.planning).not.toContain("Deliverables go");
  expect(opened.delegate).toContain("Analyze and report only");
  expect(opened.delegate).not.toContain("make the edits yourself");
  expect(opened.delegate).not.toContain("Deliverables go");
  expect(opened.principal).toContain("Deliverables go");
  expect(opened.handoff).toContain("CODEBUN HANDOFF");
  expect(opened.handoff).toContain("EARLIER_REQUEST");
});

test("a project conversation keeps the project instructions", async () => {
  const opened = await openedInstructions();
  for (const text of [opened.principal, opened.delegate]) {
    expect(text).toContain("Workspace roots are distinct projects");
    expect(text).toContain("Parent project instructions still apply according to native rules. The current principal can review_changes");
    expect(text).toContain("paths inside a workspace folder");
    expect(text).not.toContain("independent conversation");
  }
});
