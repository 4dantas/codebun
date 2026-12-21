export const locales = ["pt", "en", "es", "fr", "de"] as const;
export type Locale = (typeof locales)[number];
export const localeNames: Record<Locale, string> = {
  pt: "Português",
  en: "English",
  es: "Español",
  fr: "Français",
  de: "Deutsch",
};
export const isLocale = (locale: unknown): locale is Locale =>
  locales.includes(locale as Locale);
export function detectLocale(languageTag = ""): Locale {
  const [language] = languageTag.trim().toLowerCase().split(/[-_.@]/);
  return isLocale(language) ? language : "en";
}

export function systemLocale(environment: NodeJS.ProcessEnv): Locale {
  return detectLocale(environment.LC_ALL || environment.LC_MESSAGES || environment.LANG);
}

export function forEachLocale<Translation>(translate: (locale: Locale) => Translation) {
  return Object.fromEntries(locales.map((locale) => [locale, translate(locale)])) as Record<Locale, Translation>;
}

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
