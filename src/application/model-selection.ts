import { modelFamily } from "../domain/models/family";
import type { Conversation, EngineId, ModelOption } from "../domain/types";
import { t } from "../i18n/core";
import type { PrincipalSwitchRecord } from "../ports/persistence";
import type { Coordinator } from "./coordinator";
import { modelProfiles } from "./model-profiles";
import { exactModelKey, hasNewerVersion, rememberedModelSettings, succeedingModel } from "./model-succession";
import { automaticModelKey } from "./models";
import { canRunWith } from "./run-settings";
import { catalogueOf, type SessionSettings } from "./session-opening";

export function rememberedSettings(
  coordinator: Coordinator,
  engine: EngineId,
): SessionSettings & { model?: string } {
  const { settings, exactModel } = rememberedModelSettings(coordinator.store, engine);
  const successor = exactModel ? undefined : successorOf(coordinator, engine, settings);
  return { ...settings, exactModel, ...(successor && { model: successor, succeeds: settings.model }) };
}

export function requestedModel(coordinator: Coordinator) {
  const { id, model } = coordinator.conversation;
  if (model === coordinator.store.preference(automaticModelKey(id))) return undefined;
  return coordinator.succeedingModel() ?? model;
}

export function succeedingPrincipalModel(coordinator: Coordinator): string | undefined {
  const { id, engine, model } = coordinator.conversation;
  return model === coordinator.store.preference(exactModelKey(id))
    ? undefined
    : successorOf(coordinator, engine, coordinator.conversation);
}

function successorOf(
  coordinator: Coordinator,
  engine: EngineId,
  { model, effort, ultracode }: Pick<Conversation, "model" | "effort" | "ultracode">,
) {
  const successor = model && succeedingModel(coordinator.store, coordinator.offeredModels(engine), model);
  const allowed = coordinator.allowedModels(engine);
  return successor && canRunWith(successor, effort, ultracode) && (!allowed || allowed.includes(successor.id))
    ? successor.id
    : undefined;
}

export function olderChoice(coordinator: Coordinator, engine: EngineId, model: string | undefined) {
  return model && hasNewerVersion(coordinator.offeredModels(engine), model) ? model : undefined;
}

interface SettingsMemory {
  automatic: boolean;
  conversation: Conversation;
  principalSwitch: PrincipalSwitchRecord | undefined;
}

export function rememberSettings(
  coordinator: Coordinator,
  { automatic, conversation, principalSwitch }: SettingsMemory,
) {
  const { id, engine, mode, model, effort, ultracode } = conversation;
  const preferences = { [automaticModelKey(id)]: automatic ? model || "" : "" };
  if (coordinator.canRememberPrincipalDefaults?.() !== false) {
    preferences.engine = engine;
    preferences.mode = mode;
    const exact = !!model && model === coordinator.store.preference(exactModelKey(id));
    preferences[`engine-model-settings:${engine}`] = JSON.stringify({
      model, effort, ultracode, automatic, exact,
    });
  }
  coordinator.store.saveConversationSettings(conversation, preferences, principalSwitch);
}

export function familyModel(coordinator: Coordinator, engine: EngineId, model: string) {
  const allowed = coordinator.allowedModels(engine);
  const models = coordinator.offeredModels(engine).filter((option) => !allowed || allowed.includes(option.id));
  if (models.some((option) => option.id === model)) return model;
  const newestOfFamily = modelProfiles(coordinator.store, engine, models)
    .find((profiled) => profiled.newest && modelFamily(profiled.model.id) === model.toLowerCase());
  return newestOfFamily?.model.id ?? model;
}

export function selectedModel(coordinator: Coordinator): ModelOption | undefined {
  const capabilities = coordinator.main.session?.capabilities;
  const id = capabilities?.selectedModel || coordinator.conversation.model;
  const models = capabilities ? catalogueOf(capabilities) : [];
  return (
    models.find((model) => model.id === id) ||
    (!id ? models.find((model) => model.isDefault) || models[0] : undefined)
  );
}

export function cachedModels(coordinator: Coordinator, engine: EngineId): ModelOption[] {
  const principal = coordinator.main?.engine === engine ? coordinator.main.session?.capabilities.modelOptions : undefined;
  if (principal?.length) return principal;
  const live = [...coordinator.actors.values()].find((actor) => actor.engine === engine && actor.session)
    ?.session?.capabilities.modelOptions;
  if (live?.length) return live;
  return coordinator.savedCatalogues.read(engine);
}

export function modelOptions(coordinator: Coordinator): Promise<ModelOption[]> {
  const catalogue = () => catalogueOf(coordinator.main.session!.capabilities);
  if (coordinator.main.session) return Promise.resolve(catalogue());
  if (coordinator.modelRefresh) return coordinator.modelRefresh;
  const request = openForCatalogue(coordinator).then(catalogue).finally(() => {
    coordinator.modelRefresh = undefined;
  });
  coordinator.modelRefresh = request;
  return request;
}

async function openForCatalogue(coordinator: Coordinator) {
  const actor = coordinator.main;
  while (
    actor === coordinator.main &&
    actor.busy &&
    !actor.session &&
    !coordinator.closing
  )
    await new Promise((resolve) => setTimeout(resolve, 20));
  if (coordinator.closing) throw new Error(t("core.sessionClosing"));
  if (!coordinator.main.session) await coordinator.switch(coordinator.conversation.engine);
}
