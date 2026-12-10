import { t } from "../i18n/core";
import { newestModel } from "../application/models";
import { catalogueOf } from "../application/session-opening";
import type { Capabilities, ModelOption } from "../domain/types";

export function supportsUltracode(model: ModelOption | undefined) {
  return !!model && (model.efforts.length > 0 || !!model.supportsThinking);
}

export function cachedChoice(
  cached: ModelOption[],
  modelId: string | undefined,
) {
  if (modelId) return cached.find((option) => option.id === modelId);
  return (
    newestModel(cached) ??
    cached.find((option) => option.isDefault) ??
    cached[0]
  );
}

export function canRunWith(
  model: ModelOption,
  effort: string | undefined,
  ultracode: boolean | undefined,
) {
  return (
    (!effort || model.efforts.includes(effort)) &&
    (ultracode !== true || supportsUltracode(model))
  );
}

export function catalogueValidator(
  model: string | undefined,
  effort: string | undefined,
  ultracode: boolean,
) {
  return (capabilities: Capabilities) => {
    const catalogue = catalogueOf(capabilities);
    if (model && !catalogue.some((option) => option.id === model))
      throw new Error(t("core.modelNotAnnounced"));
    const effective =
      catalogue.find(
        (option) => option.id === (capabilities.selectedModel ?? model),
      ) ??
      catalogue.find((option) => option.isDefault) ??
      catalogue[0];
    if (effort && !effective?.efforts.includes(effort))
      throw new Error(t("core.effortUnsupported"));
    if (ultracode && !supportsUltracode(effective))
      throw new Error(t("core.ultracodeUnavailable"));
  };
}
