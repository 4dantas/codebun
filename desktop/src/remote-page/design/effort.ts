import type { useT, TextKey } from "../i18n";

const effortKeys = new Map<string, TextKey>([
  ["none", "remote.effort.none"],
  ["minimal", "remote.effort.minimal"],
  ["low", "remote.effort.low"],
  ["medium", "remote.effort.medium"],
  ["high", "remote.effort.high"],
  ["xhigh", "remote.effort.xhigh"],
  ["max", "remote.effort.max"],
]);

export function formatEffort(effort: string, translate: ReturnType<typeof useT>) {
  const key = effortKeys.get(effort);
  return key ? translate(key) : effort;
}
