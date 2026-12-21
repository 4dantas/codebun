import type { Snapshot } from "../../contracts/protocol";

type ModelSnapshot = Pick<Snapshot, "conversation" | "model" | "modelCatalogue" | "switching" | "switchTarget">;

export function readModelSelection(snapshot: ModelSnapshot) {
  const { conversation, model, modelCatalogue } = snapshot;
  const target = snapshot.switching && snapshot.switchTarget || conversation;
  const models = modelCatalogue?.engine === target.engine ? modelCatalogue.models : [];
  const sameSelection = target.engine === conversation.engine && target.model === conversation.model;
  const match = target.model
    ? models.find((option) => option.id === target.model)
    : models.find((option) => option.isDefault) ?? models[0];
  const selected = sameSelection ? model ?? match : match;
  const efforts = selected?.efforts ?? [];
  return {
    target,
    models,
    modelId: selected?.id ?? target.model,
    modelName: selected?.name ?? target.model,
    efforts,
    effort: target.effort ?? selected?.defaultEffort ?? efforts[0],
    supportsThinking: efforts.length > 0 || !!selected?.supportsThinking,
  };
}

export type ModelSelection = ReturnType<typeof readModelSelection>;
