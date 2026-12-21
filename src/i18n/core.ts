import { fill, locales, translator, type Locale, type Vars } from "./index";
import { pt } from "./core.pt";
import { en } from "./core.en";
import { es } from "./core.es";
import { fr } from "./core.fr";
import { de } from "./core.de";

export type CoreKey = keyof typeof pt;

const dictionaries = { pt, en, es, fr, de };
const coreTranslations = translator(dictionaries);

export const t = coreTranslations.t;
export const setCoreLocale = (locale: Locale) => coreTranslations.setLocale(locale);
export const coreLocale = () => coreTranslations.locale;
export const textIn = (locale: Locale, key: CoreKey, variables?: Vars) => fill(dictionaries[locale][key], variables);
export const variants = (key: CoreKey) =>
  locales.map((locale) => dictionaries[locale][key]);
export const randomPhrasing = (key: CoreKey, variables?: Vars) => {
  const phrasings = t(key, variables).split("\n");
  return phrasings[Math.floor(Math.random() * phrasings.length)]!;
};
