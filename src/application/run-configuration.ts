import type { Mode, ModelOption, RunSettings } from "../domain/types";
import { t } from "../i18n/core";
import type { Coordinator } from "./coordinator";
import { cachedChoice, canRunWith, catalogueValidator, supportsUltracode } from "./run-settings";

type RequestedSettings = RunSettings & { model?: string; mode?: Mode };

export async function configure(coordinator: Coordinator, settings: RequestedSettings) {
  const mode = requestedMode(coordinator, settings.mode);
  if (changesOnlyMode(settings)) {
    await switchMode(coordinator, mode);
    return;
  }
  const { models, useCache, cachedModel } = await availableChoices(coordinator, settings);
  const model = chosenModel(coordinator, settings);
  const selected =
    models.find((option) => option.id === model) ||
    (!model ? coordinator.selectedModel() ?? (useCache ? cachedModel : undefined) : undefined);
  requireSelectableModel(coordinator, model, selected);
  const effort = chosenEffort(coordinator, settings, model);
  if (effort && !selected?.efforts.includes(effort))
    throw new Error(t("core.effortUnsupported"));
  const ultracode = chosenUltracode(coordinator, settings, selected);
  const { engine, model: previousModel, workspace } = coordinator.conversation;
  const choice = Object.hasOwn(settings, "model")
    ? { exactModel: coordinator.olderChoice(engine, model) }
    : { succeeds: model && model !== previousModel ? previousModel : undefined };
  await coordinator.switch(engine, {
    mode,
    model,
    rootId: workspace.activeRootId,
    settings: {
      effort,
      ultracode,
      ...choice,
      validateCatalogue: useCache
        ? catalogueValidator(model, effort, ultracode)
        : undefined,
    },
  });
}

function requestedMode(coordinator: Coordinator, requested: Mode | undefined): Mode {
  const mode =
    requested === "code"
      ? "auto"
      : requested || coordinator.conversation.mode;
  if (!["goal", "plan", "auto", "code"].includes(mode))
    throw new Error(t("core.chooseMode"));
  return mode;
}

const changesOnlyMode = (settings: RequestedSettings) =>
  settings.mode !== undefined &&
  Object.keys(settings).every((key) => key === "mode");

async function switchMode(coordinator: Coordinator, mode: Mode) {
  if (mode === coordinator.conversation.mode) return;
  await coordinator.switch(
    coordinator.conversation.engine,
    { mode, connection: "on-send" },
  );
}

function chosenModel(coordinator: Coordinator, settings: RequestedSettings) {
  return Object.hasOwn(settings, "model") ? settings.model : coordinator.requestedModel();
}

function chosenEffort(coordinator: Coordinator, settings: RequestedSettings, model: string | undefined) {
  if (Object.hasOwn(settings, "effort")) return settings.effort;
  const keepsModel = !Object.hasOwn(settings, "model") || model === coordinator.conversation.model;
  return keepsModel ? coordinator.conversation.effort : undefined;
}

function idleCatalogue(coordinator: Coordinator): ModelOption[] {
  const isIdle = !coordinator.main.session && !coordinator.main.busy && !coordinator.modelRefresh;
  return isIdle ? coordinator.cachedModels(coordinator.main.engine) : [];
}

async function availableChoices(coordinator: Coordinator, settings: RequestedSettings) {
  const cached = idleCatalogue(coordinator);
  const cachedModelId = chosenModel(coordinator, settings);
  const cachedModel = cachedChoice(cached, cachedModelId);
  const useCache = !!cachedModel &&
    canRunWith(cachedModel, chosenEffort(coordinator, settings, cachedModelId), settings.ultracode);
  const models = useCache ? cached : await coordinator.modelOptions();
  return { models, useCache, cachedModel };
}

function requireSelectableModel(
  coordinator: Coordinator,
  model: string | undefined,
  selected: ModelOption | undefined,
) {
  if (!model) return;
  if (!selected) throw new Error(t("core.modelNotAnnounced"));
  const allowed = coordinator.allowedModels(coordinator.conversation.engine);
  if (allowed && model !== coordinator.conversation.model && !allowed.includes(model))
    throw new Error(t("core.modelUnavailable", { model, models: allowed.join(", ") }));
}

function chosenUltracode(
  coordinator: Coordinator,
  settings: RequestedSettings,
  selected: ModelOption | undefined,
) {
  const ultracode = settings.ultracode ?? coordinator.conversation.ultracode ?? false;
  if (!ultracode || supportsUltracode(selected)) return ultracode;
  if (settings.ultracode === true)
    throw new Error(t("core.ultracodeUnavailable"));
  return false;
}
