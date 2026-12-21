import { expect, test } from "bun:test";
import type { Snapshot } from "../../contracts/protocol";
import { readModelSelection } from "./model-selection";

const models = [
  { id: "fast", name: "Fast", efforts: [] },
  { id: "pro", name: "Pro", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" },
];
const conversation: Snapshot["conversation"] = {
  id: "session",
  workspace: { id: "workspace", name: "Workspace", activeRootId: "root", folders: [] },
  title: "Model selection",
  engine: "codex",
  mode: "auto",
  generation: 0,
  createdAt: "",
};
const snapshot = { conversation, modelCatalogue: { engine: conversation.engine, models }, switching: false };

test("an unconfigured conversation shows the announced default model and effort", () => {
  expect(readModelSelection(snapshot)).toMatchObject({
    modelId: "pro", modelName: "Pro", effort: "high", supportsThinking: true,
  });
});

test("a live model overrides cached defaults, including thinking without an effort selector", () => {
  expect(readModelSelection({
    ...snapshot,
    model: { ...models[0]!, supportsThinking: true },
  })).toMatchObject({ modelId: "fast", supportsThinking: true, efforts: [] });
});

test("a pending model change uses the target capabilities, a pending account change drops the old list", () => {
  const changing = { ...snapshot, switching: true, model: models[1] };
  expect(readModelSelection({
    ...changing, switchTarget: { engine: "codex", model: "fast", mode: "plan" },
  })).toMatchObject({ modelId: "fast", supportsThinking: false, efforts: [] });
  expect(readModelSelection({
    ...changing, switchTarget: { engine: "claude", mode: "plan" },
  })).toMatchObject({ models: [], modelId: undefined, supportsThinking: false });
});

test("a saved model missing from the catalog keeps its name without borrowing other models' options", () => {
  const saved = { ...conversation, model: "custom" };
  expect(readModelSelection({ ...snapshot, conversation: saved })).toMatchObject({
    modelName: "custom", modelId: "custom", efforts: [], supportsThinking: false,
  });
  expect(readModelSelection({ conversation: saved, switching: false }).models).toEqual([]);
});
