import { fill, type Locale, type Vars } from "../../../../src/i18n";
import type { pt } from "./dictionary.pt";

export type TextKey = keyof typeof pt;
type Dictionary = Record<TextKey, string>;

const loaders: Record<Locale, () => Promise<Dictionary>> = {
  pt: async () => (await import("./dictionary.pt")).pt,
  en: async () => (await import("./dictionary.en")).en,
  es: async () => (await import("./dictionary.es")).es,
  fr: async () => (await import("./dictionary.fr")).fr,
  de: async () => (await import("./dictionary.de")).de,
};
const loaded: Partial<Record<Locale, Dictionary>> = {};
const pending = new Map<Locale, Promise<void>>();
export const listeners = new Set<() => void>();
let locale: Locale = "pt";
let version = 0;
export const readVersion = () => version;

function announceChange() {
  version++;
  for (const listener of listeners) listener();
}

export function registerDictionary(language: Locale, dictionary: Dictionary) {
  loaded[language] = dictionary;
  announceChange();
}

export function loadLocale(language: Locale): Promise<void> {
  if (loaded[language]) return Promise.resolve();
  let loading = pending.get(language);
  if (!loading) {
    loading = loaders[language]()
      .then((dictionary) => registerDictionary(language, dictionary))
      .catch(async (error: unknown) => {
        console.error(error);
        if (language !== "en") await loadLocale("en");
      })
      .finally(() => pending.delete(language));
    pending.set(language, loading);
  }
  return loading;
}

const current = () => loaded[locale] ?? loaded.en ?? loaded.pt;

export const i18n = {
  get locale() {
    return locale;
  },
  setLocale(next: Locale) {
    const isAlreadyLoadedChange = next !== locale && !!loaded[next];
    locale = next;
    if (isAlreadyLoadedChange) announceChange();
    void loadLocale(next);
  },
  ready: () => loadLocale(locale),
  t: (key: TextKey, variables?: Vars) =>
    fill(current()?.[key] ?? key, variables),
};
export const t = (key: TextKey, variables?: Vars) => i18n.t(key, variables);
