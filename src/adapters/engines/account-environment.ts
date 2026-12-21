import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { isAccountEngine, providerEngine, type AccountEngineId, type EngineId } from "../../domain/types";
import { stateDirectory } from "../storage/state-directory";

export function accountDirectory(engine: AccountEngineId) {
  if (!isAccountEngine(engine)) throw new Error("Invalid account ID");
  return join(stateDirectory(), "accounts", providerEngine(engine), engine.split("@")[1]!);
}

export function accountEnvironment(engine: EngineId, inherited = process.env) {
  if (!isAccountEngine(engine)) return undefined;
  const directory = accountDirectory(engine);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const environment = { ...inherited };
  for (const key of [
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "OPENAI_API_KEY",
    "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
  ]) delete environment[key];
  const variable = providerEngine(engine) === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  environment[variable] = directory;
  return environment;
}
