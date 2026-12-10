import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture } from "./helpers";

test("legacy notes stay on disk but are no longer injected into sessions", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(new Store(join(sandbox.directory, "state/db")), await loadWorkspace(sandbox.repo), adapters);
  try {
    const directory = join(sandbox.repo, ".codebun", "notes");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "context.md");
    const content = "# LEGACY_NOTE_TITLE\nLEGACY_NOTE_BODY";
    await writeFile(path, content);
    await core.send("Inspecione o projeto");
    const instructions = adapters.codex.sessions[0]!.options.instructions;
    expect(instructions).not.toContain("LEGACY_NOTE_TITLE");
    expect(instructions).not.toContain("LEGACY_NOTE_BODY");
    expect(instructions).not.toContain("read_notes");
    expect(await readFile(path, "utf8")).toBe(content);
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
