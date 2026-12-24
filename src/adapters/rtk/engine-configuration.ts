import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { EngineId } from "../../domain/types";

const readTextOrEmpty = (path: string) =>
  readFile(path, "utf8").catch(() => "");

async function hasRtkHook(
  settingsPath: string,
  hooksIn: (settings: any) => any[],
) {
  try {
    const settings = JSON.parse((await readTextOrEmpty(settingsPath)) || "{}");
    return hooksIn(settings).some((hook: any) =>
      /\brtk\b/.test(hook.command || ""),
    );
  } catch {
    return false;
  }
}

export const rtkDetectors: Record<
  EngineId,
  (engineHome: string, cwd: string) => Promise<boolean>
> = {
  claude: (engineHome) =>
    hasRtkHook(join(engineHome, "settings.json"), (settings) =>
      (settings.hooks?.PreToolUse || []).flatMap(
        (matcher: any) => matcher.hooks || [],
      ),
    ),
  codex: async (engineHome) =>
    /\bRTK\.md\b/.test(await readTextOrEmpty(join(engineHome, "AGENTS.md"))),
  opencode: async () => false,
  "acp:qwen-code": async () => false,
  "acp:kimi-code": async () => false,
  cursor: (engineHome) =>
    hasRtkHook(
      join(engineHome, "hooks.json"),
      (settings) => settings.hooks?.preToolUse || [],
    ),
  antigravity: async (engineHome, cwd) => {
    const found = await Promise.all(
      [
        join(cwd, ".agents/rules/antigravity-rtk-rules.md"),
        join(cwd, ".agents/plugins/rtk/hooks.json"),
        join(engineHome, "config/plugins/rtk/hooks.json"),
      ].map(readTextOrEmpty),
    );
    return found.some(Boolean);
  },
};
