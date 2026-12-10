import { expect, test } from "bun:test";
import { newestModel, newestModelIds } from "../src/application/models";
import type { ModelOption } from "../src/domain/types";

const catalogue = (modelIds: string[], defaultModelId = modelIds[0]): ModelOption[] =>
  modelIds.map((id) => ({ id, name: id, efforts: [], isDefault: id === defaultModelId }));

test.each([
  [
    "Claude Fable",
    [
      "claude-fable-5-9",
      "claude-fable-5-10",
      "claude-opus-6-0",
      "claude-haiku-7-0",
    ],
    "claude-fable-5-10",
  ],
  [
    "Claude Sonnet",
    [
      "claude-3-7-sonnet-20250219",
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-4-5-20251001",
      "claude-opus-5-0",
    ],
    "claude-sonnet-4-5-20251001",
  ],
  [
    "Claude Opus",
    [
      "claude-opus-4-5",
      "claude-opus-4-6",
      "claude-sonnet-9-0",
      "claude-haiku-10-0",
    ],
    "claude-opus-4-6",
  ],
  [
    "Claude Haiku",
    [
      "claude-3-5-haiku-20241022",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-5-2",
    ],
    "claude-haiku-4-5-20251001",
  ],
  [
    "Codex full",
    ["gpt-5.9", "gpt-5.10", "gpt-6-mini", "gpt-7-codex"],
    "gpt-5.10",
  ],
  [
    "Codex mini",
    ["gpt-5.1-mini", "gpt-5.2-mini", "gpt-6", "gpt-7-codex-mini"],
    "gpt-5.2-mini",
  ],
  [
    "Codex coding",
    ["gpt-5.1-codex", "gpt-5.2-codex", "gpt-6-codex-mini", "gpt-7"],
    "gpt-5.2-codex",
  ],
  [
    "Gemini Pro",
    [
      "gemini-2.5-pro",
      "gemini-3.1-pro",
      "gemini-4-flash",
      "gemini-5-pro-preview",
    ],
    "gemini-3.1-pro",
  ],
  [
    "Gemini Flash",
    [
      "gemini-2.5-flash",
      "gemini-3.1-flash",
      "gemini-4-flash-lite",
      "gemini-5-pro",
    ],
    "gemini-3.1-flash",
  ],
] as const)(
  "%s compares numeric versions without crossing families",
  (_, modelIds, expectedNewestModelId) => {
    const models = catalogue([...modelIds]);
    expect(newestModel(models)?.id).toBe(expectedNewestModelId);
    expect(newestModel(models.toReversed())?.id).toBe(expectedNewestModelId);
    expect(newestModel(models, modelIds[0])?.id).toBe(expectedNewestModelId);
  },
);

test("unversioned defaults and unknown catalogues keep the engine default", () => {
  expect(newestModel([])).toBeUndefined();
  expect(
    newestModel(catalogue(["opus", "claude-opus-4-6", "sonnet"])),
  ).toBeUndefined();
  expect(newestModel(catalogue(["auto", "gemini-3.1-pro"]))).toBeUndefined();
  expect(
    newestModel(catalogue(["gpt-5.1", "gpt-5.2"], "missing")),
  ).toBeUndefined();
});

test("menu badges agree with individual lookup for ties, aliases and distinct families", () => {
  const models = catalogue(["default", "a-1", "a-2", "A-2.0", "b-4", "b-14", "x-auto"]);
  expect([...newestModelIds(models)]).toEqual(models.filter(model => newestModel(models, model.id)?.id === model.id).map(model => model.id));
});
