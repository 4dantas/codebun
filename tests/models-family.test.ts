import { expect, test } from "bun:test";
import { modelFamily, modelVersion } from "../src/domain/models/family";

test.each([
  ["claude-opus-5-5", "claude-opus", "5.5"],
  ["claude-opus-5-5-high-fast", "claude-opus", "5.5"],
  ["claude-4.6-opus-high", "claude-opus", "4.6"],
  ["claude-haiku-4-5-20251001", "claude-haiku", "4.5"],
  ["gpt-6.1-sol", "gpt-sol", "6.1"],
  ["gpt-5.5-extra-high", "gpt", "5.5"],
  ["gpt-5.5-extra-low", "gpt", "5.5"],
  ["gpt-5.5-xlow", "gpt", "5.5"],
  ["gpt-5.5-extra-high-fast", "gpt", "5.5"],
  ["gpt-5.3-codex-low", "gpt-codex", "5.3"],
  ["grok-4.7-xhigh-fast", "grok", "4.7"],
  ["cursor-grok-4.6-high", "cursor-grok", "4.6"],
  ["gemini-3.8-flash-medium", "gemini-flash", "3.8"],
  ["kimi-k3-high", "kimi", "3"],
  ["kimi-k2.7-code", "kimi-code", "2.7"],
  ["deepseek-v41-flash-1017-medium", "deepseek-flash", "4.1"],
  ["gpt-oss-120b-medium", "gpt-oss", ""],
  ["composer-2.5", "composer", "2.5"],
  ["muse-wonder-1.0-high", "muse-wonder", "1.0"],
  ["gemini-3.1-pro", "gemini-pro", "3.1"],
  ["claude-4.6-sonnet-medium-thinking", "claude-sonnet", "4.6"],
  ["gpt-reserve", "gpt-reserve", ""],
  ["glm-5p3", "glm", "5.3"],
  ["auto", "auto", ""],
  ["codex-auto-review", "codex-auto-review", ""],
  ["CLAUDE-3-7-SONNET-20250219-thinking", "claude-sonnet", "3.7"],
  ["gpt-6.1-sol-max", "gpt-sol", "6.1"],
])("%s identifies family %s and version %s", (modelId, expectedFamily, expectedVersion) => {
  expect(modelFamily(modelId)).toBe(expectedFamily);
  expect(modelVersion(modelId)).toBe(expectedVersion);
});
