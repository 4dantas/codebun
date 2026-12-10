import { defaultIconPackId, type IconPackId } from "../../../contracts/extensions";
import type { ICON_SOURCES } from "../icon-sources";
import lucide from "./lucide";

export type IconName = keyof typeof ICON_SOURCES;

export interface IconPack {
  id: IconPackId;
  viewBox: string;
  icons: Record<IconName, readonly [line: string, bold: string]>;
}

const listeners = new Set<() => void>();
let current: IconPack = lucide;
let requested: IconPackId = defaultIconPackId;
let solar: Promise<IconPack> | undefined;

export const currentIconPack = () => current;
export function subscribeIconPack(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function publish(pack: IconPack) {
  if (pack !== current) {
    current = pack;
    for (const listener of listeners) listener();
  }
}

export async function selectIconPack(id: IconPackId) {
  requested = id;
  if (id === defaultIconPackId) {
    publish(lucide);
    return;
  }
  const pack = await (solar ??= import("./solar")
    .then((module) => module.default)
    .catch((error) => {
      solar = undefined;
      throw error;
    }));
  if (requested === id) publish(pack);
}
