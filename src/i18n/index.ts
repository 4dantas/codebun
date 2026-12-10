export const locales = ["pt", "en"] as const;
export type Locale = (typeof locales)[number];
export const localeNames: Record<Locale, string> = {
  pt: "Português",
  en: "English",
};
export const isLocale = (locale: unknown): locale is Locale =>
  locales.includes(locale as Locale);
export const detectLocale = (languageTag = ""): Locale =>
  languageTag.toLowerCase().startsWith("pt") ? "pt" : "en";

export type Vars = Record<string, string | number>;
export const fill = (text: string, variables?: Vars) =>
  variables
    ? text.replace(/\{(\w+)\}/g, (match, name) =>
        name in variables ? String(variables[name]) : match,
      )
    : text;

export function translator<Key extends string>(
  dictionaries: Record<Locale, Record<Key, string>>,
  initialLocale: Locale = "pt",
) {
  let locale = initialLocale;
  return {
    get locale() {
      return locale;
    },
    setLocale(nextLocale: Locale) {
      locale = nextLocale;
    },
    t: (key: Key, variables?: Vars) => fill(dictionaries[locale][key], variables),
  };
}
