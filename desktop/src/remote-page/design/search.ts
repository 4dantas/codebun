import { i18n } from "../i18n/registry";

export function searchText(text: string, locale = i18n.locale) {
  const normalized = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
  return locale === "de" ? normalized.replaceAll("ß", "ss") : normalized;
}
