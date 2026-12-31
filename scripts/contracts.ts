import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createCoordinator } from "../src/composition/local-coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { nativeAdapters } from "../src/adapters/engines";
import { ControlServer } from "../src/adapters/mcp/control";
const dir = await mkdtemp(join(tmpdir(), "codebun-contracts-"));
const core = createCoordinator(
  new Store(join(dir, "state/db")),
  await loadWorkspace(dir),
  nativeAdapters(),
);
const server = new ControlServer(core, {
  command: process.execPath,
  args: [resolve("src/cli.ts")],
});
try {
  await server.start();
  await core.switch("codex", { mode: "plan" });
  const session = core.main.session!;
  const skills = await session.inspect?.("skill");
  const mcp = await session.inspect?.("mcp");
  console.log(
    JSON.stringify({
      engine: "codex",
      connected: true,
      skills: skills?.length,
      mcp: mcp?.map((server) => ({ name: server.name, status: server.status })),
    }),
  );
  await core.switch("antigravity", { mode: "plan" });
  console.log(
    JSON.stringify({
      engine: "antigravity",
      connected: true,
      capabilities: core.main.session?.capabilities,
      commands: (await core.main.session?.inspect?.("command"))?.map(
        (command) => command.name,
      ),
    }),
  );
} finally {
  await core.shutdown();
  await server.close();
  await rm(dir, { recursive: true, force: true });
}
