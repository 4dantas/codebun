import { coreLocale } from "../i18n/core";
import type { Locale } from "../i18n";

const localeTags: Record<Locale, string> = { pt: "pt-BR", en: "en-US", es: "es-ES", fr: "fr-FR", de: "de-DE" };
export const localeTag = (locale: Locale = coreLocale()) => localeTags[locale];

const cache = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat | Intl.RelativeTimeFormat>();
function cachedFormatter<T>(kind: string, locale: Locale, options: object, createFormatter: (tag: string) => T): T {
  const key = `${kind}|${locale}|${JSON.stringify(options)}`;
  let formatter = cache.get(key) as T | undefined;
  if (!formatter) cache.set(key, (formatter = createFormatter(localeTag(locale))) as never);
  return formatter;
}

const parseDate = (timestamp: string | number) => {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

export function formatDuration(milliseconds: number, coarse = false) {
  const seconds = Number.isFinite(milliseconds) ? Math.max(0, Math.floor(milliseconds / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return coarse || !(seconds % 60) ? `${minutes}min` : `${minutes}min ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}min` : `${hours}h`;
}

export function formatClockTime(iso: string, locale: Locale = coreLocale()) {
  const date = parseDate(iso);
  const options = { hour: "2-digit", minute: "2-digit" } as const;
  return date ? cachedFormatter("clock", locale, options, (tag) => new Intl.DateTimeFormat(tag, options)).format(date) : "";
}

export function formatDateTime(
  timestamp: string | number,
  locale: Locale = coreLocale(),
  options: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" },
) {
  const date = parseDate(timestamp);
  return date ? cachedFormatter("date", locale, options, (tag) => new Intl.DateTimeFormat(tag, options)).format(date) : "";
}

const relativeTimeUnits = [
  ["minute", 60],
  ["hour", 24],
  ["day", 30],
  ["month", 12],
  ["year", Infinity],
] as const;

export function formatRelativeTime(iso: string, locale: Locale = coreLocale(), now = Date.now()) {
  let distanceInUnit = (Date.parse(iso) - now) / 60_000;
  if (!Number.isFinite(distanceInUnit)) return "";
  const options = { numeric: "auto" } as const;
  const formatter = cachedFormatter("relative", locale, options, (tag) => new Intl.RelativeTimeFormat(tag, options));
  if (Math.abs(distanceInUnit) < 1) return formatter.format(0, "second");
  for (const [unit, size] of relativeTimeUnits) {
    if (Math.abs(Math.round(distanceInUnit)) < size) return formatter.format(Math.round(distanceInUnit), unit);
    distanceInUnit /= size;
  }
  return "";
}

export const formatNumber = (value: number, locale: Locale = coreLocale(), options: Intl.NumberFormatOptions = {}) =>
  cachedFormatter("number", locale, options, (tag) => new Intl.NumberFormat(tag, options)).format(value);

export const formatCompactNumber = (value: number, locale?: Locale) =>
  formatNumber(value, locale, { notation: "compact", maximumFractionDigits: 1 });

export const formatUsd = (value: number, locale?: Locale) =>
  formatNumber(value, locale, { style: "currency", currency: "USD" });

const byteUnits = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;
export function formatBytes(bytes: number, locale?: Locale) {
  const unitIndex = Math.min(3, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  return formatNumber(bytes / 1000 ** unitIndex, locale, { style: "unit", unit: byteUnits[unitIndex], maximumFractionDigits: 1 });
}
