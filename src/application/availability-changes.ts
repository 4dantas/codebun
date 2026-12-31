import type { Availability, EngineId } from "../domain/types";
import { availabilityKey, checkAvailability, saveSpaceAvailability } from "./availability";
import { permittedSameAgentEngine } from "./conversation-startup";
import type { Coordinator } from "./coordinator";
import { withKnownModels } from "./model-succession";

export type AvailabilityScope = "workspace" | "session" | "space";

export function setAvailability(coordinator: Coordinator, scope: AvailabilityScope, value?: Availability) {
  const chosen = value === undefined
    ? undefined
    : withKnownModels(checkAvailability(value), (engine) => coordinator.offeredModels(engine));
  storeAvailability(coordinator, scope, chosen);
  coordinator.notify();
  followPermittedSameAgentEngine(coordinator);
}

function storeAvailability(coordinator: Coordinator, scope: AvailabilityScope, chosen?: Availability) {
  const { store, conversation } = coordinator;
  if (scope === "space")
    saveSpaceAvailability(store, conversation.workspace.id, Object.keys(coordinator.adapters) as EngineId[], chosen);
  else if (scope === "workspace")
    store.setPreference(
      availabilityKey(conversation.workspace.id),
      chosen ? JSON.stringify(chosen) : "",
    );
  else {
    const { availability: _, ...rest } = conversation;
    coordinator.conversation = chosen ? { ...rest, availability: chosen } : rest;
    store.saveConversation(coordinator.conversation);
  }
}

export function followPermittedSameAgentEngine(coordinator: Coordinator) {
  const replacement = permittedSameAgentEngine(coordinator);
  if (!replacement || coordinator.main.busy || coordinator.switching || coordinator.main.state === "unknown") return;
  const { effort, ultracode } = coordinator.conversation;
  void coordinator.switch(replacement, {
    model: coordinator.requestedModel(),
    settings: { effort, ultracode },
    connection: "on-send",
  })
    .catch(() => undefined);
}
