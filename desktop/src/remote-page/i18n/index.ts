import { useSyncExternalStore } from "react";
import { listeners, readVersion, t } from "./registry";

export { i18n, t, loadLocale, registerDictionary, type TextKey } from "./registry";

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export function useT() {
  useSyncExternalStore(subscribe, readVersion, readVersion);
  return t;
}
