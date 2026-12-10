import type { Options, SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { agentScopesAvailable, spawnScopedProcess } from "../process/agent-scope";

function spawnScopedClaudeProcess(request: SpawnOptions): SpawnedProcess {
  return spawnScopedProcess(request) as SpawnedProcess;
}

export function scopedClaudeSpawn(): Pick<Options, "spawnClaudeCodeProcess"> {
  return agentScopesAvailable() ? { spawnClaudeCodeProcess: spawnScopedClaudeProcess } : {};
}
