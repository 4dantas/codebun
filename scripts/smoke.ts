import { nativeAdapters } from "../src/adapters/engines";
import { isEngine } from "../src/domain/types";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const adapters = nativeAdapters();
const selected = process.argv
  .find((argument) => argument.startsWith("--engine="))
  ?.split("=")[1];
if (selected && !isEngine(selected))
  throw new Error(
    `Agente desconhecido: ${selected}. Use codex, claude ou antigravity.`,
  );
const directory = await mkdtemp(join(tmpdir(), "codebun-smoke-"));
try {
  for (const adapter of Object.values(adapters)) {
    if (selected && selected !== adapter.id) continue;
    const probe = await adapter.probe();
    console.log(JSON.stringify(probe));
    if (!probe.available || (adapter.id === "claude" && !probe.authenticated))
      continue;
    let session;
    try {
      session = await adapter.open(
        {
          actorId: "smoke",
          cwd: directory,
          originCwd: directory,
          roots: [directory],
          mode: "plan",
          instructions:
            "Read-only integration check. Do not use tools or modify files.",
        },
        {
          emit: (event) => {
            if (event.type !== "text") console.log(JSON.stringify(event));
          },
          ask: async () => ({ allow: false }),
        },
      );
      console.log(
        JSON.stringify({
          engine: adapter.id,
          session: "connected",
          capabilities: session.capabilities,
        }),
      );
      if (process.argv.includes("--live")) {
        const result = await session.turn(
          "Reply with exactly CODEBUN_OK. Do not use any tools.",
        );
        console.log(JSON.stringify({ engine: adapter.id, result }));
        if (!result.text.includes("CODEBUN_OK")) process.exitCode = 1;
      }
    } catch (error) {
      console.error(
        JSON.stringify({ engine: adapter.id, error: String(error) }),
      );
      process.exitCode = 1;
    } finally {
      await session?.close();
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
