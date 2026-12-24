import { CodexAdapter } from "./codex";
import { ClaudeAdapter } from "./claude";
import { AntigravityAdapter } from "./antigravity";
import { QwenCodeAdapter } from "./qwen-code";
import { KimiCodeAdapter } from "./kimi-code";
import { OpenCodeAdapter } from "./opencode";
import { CursorAdapter } from "./cursor";
import { providerEngine, type AccountEngineId, type EngineAdapter, type EngineId } from "../../domain/types";
export function accountAdapter(id: AccountEngineId, executable?: string): EngineAdapter {
  return providerEngine(id) === "claude" ? new ClaudeAdapter(executable, id) : new CodexAdapter(executable, id);
}

export function nativeAdapters(): Record<EngineId, EngineAdapter> {
  return {
    codex: new CodexAdapter(),
    claude: new ClaudeAdapter(),
    antigravity: new AntigravityAdapter(),
    cursor: new CursorAdapter(),
    opencode: new OpenCodeAdapter(),
    "acp:qwen-code": new QwenCodeAdapter(),
    "acp:kimi-code": new KimiCodeAdapter(),
  };
}
