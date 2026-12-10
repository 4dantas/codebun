import { CodexAdapter } from "./codex";
import { ClaudeAdapter } from "./claude";
import { AntigravityAdapter } from "./antigravity";
import { CursorAdapter } from "./cursor";
import type { EngineAdapter, EngineId } from "../../domain/types";
export function nativeAdapters(): Record<EngineId, EngineAdapter> {
  return {
    codex: new CodexAdapter(),
    claude: new ClaudeAdapter(),
    antigravity: new AntigravityAdapter(),
    cursor: new CursorAdapter(),
  };
}
