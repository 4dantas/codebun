import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { availableUpdates, isNewerVersion, updateEngines } from "../src/adapters/updates/updates";

test("compares dotted versions numerically", () => {
  expect(isNewerVersion("2.1.322", "2.1.319")).toBe(true);
  expect(isNewerVersion("0.10.0", "0.9.9")).toBe(true);
  expect(isNewerVersion("1.5.3", "1.5.3")).toBe(false);
  expect(isNewerVersion("1.5", "1.5.1")).toBe(false);
});

function fakeCli(updateOutput: string, updateCommand = "update") {
  const dir = mkdtempSync(join(tmpdir(), "codebun-update-"));
  const bin = join(dir, "agy");
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$*" = "${updateCommand}" ]; then printf '${updateOutput}'; touch "${dir}/done"; exit 0; fi\n[ -f "${dir}/done" ] && echo 1.2.0 || echo 1.0.0\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("announces a self-checking update and its result", async () => {
  const notices: string[] = [];
  const bin = fakeCli("Found new version 1.2.0.\\nDownloading update...\\n");
  await updateEngines(
    (notice) => notices.push(notice),
    [
      {
        engine: "antigravity",
        bin,
        found: /Found new version v?(\d+(?:\.\d+)+)/,
      },
    ],
  );
  expect(notices).toEqual([
    "Atualizando Antigravity para versão 1.2.0…",
    "Antigravity atualizado para versão 1.2.0.",
  ]);
});

test("stays silent when the registry has nothing newer", async () => {
  const notices: string[] = [];
  const bin = fakeCli("");
  await updateEngines(
    (notice) => notices.push(notice),
    [{ engine: "claude", bin, latest: async () => "1.0.0" }],
  );
  expect(notices).toEqual([]);
});

test("updates from the registry version", async () => {
  const notices: string[] = [];
  const bin = fakeCli("ok\\n");
  await updateEngines(
    (notice) => notices.push(notice),
    [{ engine: "codex", bin, latest: async () => "1.2.0" }],
  );
  expect(notices).toEqual([
    "Atualizando Codex para versão 1.2.0…",
    "Codex atualizado para versão 1.2.0.",
  ]);
});

test("confirms a Kimi Code update without an interactive terminal", async () => {
  const notices: string[] = [];
  const bin = fakeCli("ok\\n", "update --yes");
  await updateEngines(
    (notice) => notices.push(notice),
    [{ engine: "acp:kimi-code", bin, latest: async () => "1.2.0" }],
  );
  expect(notices).toEqual([
    "Atualizando Kimi Code para versão 1.2.0…",
    "Kimi Code atualizado para versão 1.2.0.",
  ]);
});

test("lists what a registry says is behind without installing, and skips engines that cannot be asked", async () => {
  const bin = fakeCli("ok\\n");
  const pendingUpdates = await availableUpdates([
    { engine: "claude", bin, latest: async () => "1.2.0" },
    { engine: "codex", bin, latest: async () => "1.0.0" },
    { engine: "cursor", bin, latest: async () => { throw new Error("offline"); } },
    { engine: "antigravity", bin },
  ]);
  expect(pendingUpdates).toEqual([{ engine: "claude", current: "1.0.0", latest: "1.2.0" }]);
  expect((await availableUpdates([{ engine: "claude", bin, latest: async () => "1.2.0" }])).length).toBe(1);
});

test("an updater that names no version is still reported when the version went up", async () => {
  const notices: string[] = [];
  await updateEngines((notice) => notices.push(notice), [{ engine: "cursor", bin: fakeCli("ok\\n") }]);
  expect(notices).toEqual(["Cursor atualizado para versão 1.2.0."]);
});
