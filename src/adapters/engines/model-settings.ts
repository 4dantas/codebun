import { t } from "../../i18n/core";
import type { ModelOption, SessionOptions } from "../../domain/types";

const effortOrder = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];
export function highestEffort(efforts: string[]) {
  return [...efforts]
    .filter((effort) => effortOrder.includes(effort))
    .sort(
      (left, right) => effortOrder.indexOf(left) - effortOrder.indexOf(right),
    )
    .at(-1);
}
export function resolveSettings(
  model: ModelOption | undefined,
  options: Pick<SessionOptions, "effort" | "ultracode">,
) {
  if (options.effort && !model?.efforts.includes(options.effort))
    throw new Error(t("settings.effortNotAnnounced"));
  if (options.ultracode && !model?.efforts.length && !model?.supportsThinking)
    throw new Error(t("settings.ultracodeUnavailable"));
  const highest =
    options.ultracode && model?.efforts.length
      ? highestEffort(model.efforts)
      : undefined;
  if (options.ultracode && model?.efforts.length && !highest)
    throw new Error(t("settings.highestUnknown"));
  return {
    effort: highest || options.effort,
    ultracode: !!options.ultracode,
    thinking: !!options.ultracode && !!model?.supportsThinking,
  };
}
export { withTimeout } from "../../application/timeout";
export const nonEmptyText = (value: unknown) =>
  typeof value === "string"
    ? value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 160)
    : undefined;
export const stringOptions = (values: unknown) =>
  Array.isArray(values)
    ? [
        ...new Set(
          values.filter(
            (value): value is string =>
              typeof value === "string" && value.length > 0,
          ),
        ),
      ]
    : [];
