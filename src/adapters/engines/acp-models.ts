import { highestEffort } from "./model-settings";
import type { ModelOption } from "../../domain/types";

export function configChoices(option: any): any[] {
  return (option?.options || []).flatMap((choice: any) =>
    Array.isArray(choice.options)
      ? configChoices(choice)
      : typeof choice.value === "string"
        ? [choice]
        : [],
  );
}

export function modelConfig(configOptions: any[]) {
  return configOptions.find(
    (option) => option.category === "model" || option.id === "model",
  );
}

export function thoughtConfig(configOptions: any[]) {
  return configOptions.find(
    (option) =>
      option.type === "select" &&
      /^(thought_level|thinking_level|reasoning_effort|effort)$/.test(
        option.category || option.id,
      ),
  );
}

export function buildModelCatalog(
  configOptions: any[],
  legacyModels: any[],
  currentModel?: string,
): ModelOption[] {
  const model = modelConfig(configOptions);
  const thought = thoughtConfig(configOptions);
  const levels = configChoices(thought).map((level) => level.value);
  const choices = configChoices(model);
  if (!choices.length)
    return legacyModels.map((legacy) => ({
      id: legacy.modelId,
      name: legacy.name || legacy.modelId,
      description: legacy.description,
      efforts: [],
      isDefault: legacy.modelId === currentModel,
    }));
  return choices.map((choice) => {
    const variants = legacyModels.flatMap((legacy) => {
      const prefix = `${choice.value}-`;
      if (!legacy.modelId?.startsWith(prefix)) return [];
      const effort = legacy.modelId.slice(prefix.length);
      return levels.includes(effort) || highestEffort([effort]) === effort
        ? [effort]
        : [];
    });
    const isCurrent = choice.value === model.currentValue;
    const efforts = isCurrent ? levels : [...new Set(variants)];
    return {
      id: choice.value,
      name: choice.name || choice.value,
      description: choice.description,
      efforts,
      defaultEffort: isCurrent ? thought?.currentValue : undefined,
      supportsThinking: efforts.length > 0,
      isDefault: isCurrent,
    };
  });
}
