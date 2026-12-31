import { fill, type Locale, type Vars } from "../../../src/i18n";
import ptMessages from "./document-messages/pt.json";
import enMessages from "./document-messages/en.json";
import esMessages from "./document-messages/es.json";
import frMessages from "./document-messages/fr.json";
import deMessages from "./document-messages/de.json";

export const pt = ptMessages;
export const en: Record<keyof typeof pt, string> = enMessages;
export const es: Record<keyof typeof pt, string> = esMessages;
export const fr: Record<keyof typeof pt, string> = frMessages;
export const de: Record<keyof typeof pt, string> = deMessages;

const documentMessagesByLocale = { pt, en, es, fr, de };
export const documentT =
  (locale: Locale) => (key: keyof typeof pt, interpolations?: Vars) =>
    fill(documentMessagesByLocale[locale][key], interpolations);
