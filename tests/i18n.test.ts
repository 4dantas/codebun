import { test, expect } from "bun:test";
import { detectLocale, systemLocale, isLocale, translator } from "../src/i18n";

test("translator follows the active locale and fills placeholders", () => {
  const translations = translator({
    pt: { hello: "Olá, {name}", count: "{n} agentes" },
    es: { hello: "Hola, {name}", count: "{n} agentes" },
    fr: { hello: "Bonjour, {name}", count: "{n} agents" },
    de: { hello: "Hallo, {name}", count: "{n} Agenten" },
    en: { hello: "Hello, {name}", count: "{n} agents" },
  });
  expect(translations.t("hello", { name: "Bruno" })).toBe("Olá, Bruno");
  translations.setLocale("en");
  expect(translations.t("count", { n: 4 })).toBe("4 agents");
  expect(translations.t("hello")).toBe("Hello, {name}");
  expect(detectLocale("pt_BR.UTF-8")).toBe("pt");
  expect(detectLocale("en-US")).toBe("en");
  expect(detectLocale()).toBe("en");
});

test("regional tags resolve to supported languages and preferences require exact codes", () => {
  expect(detectLocale("es-MX")).toBe("es");
  expect(detectLocale("FR_CA.UTF-8")).toBe("fr");
  expect(detectLocale("esoteric")).toBe("en");
  expect(detectLocale("france")).toBe("en");
  expect(detectLocale("de-DE")).toBe("de");
  expect(detectLocale("DE_at.UTF-8")).toBe("de");
  expect(detectLocale("it-IT")).toBe("en");
  expect(isLocale("de")).toBe(true);
  expect(isLocale("de-DE")).toBe(false);
  expect(systemLocale({ LANG: "de_CH.UTF-8" })).toBe("de");
  expect(isLocale("es")).toBe(true);
  expect(isLocale("fr")).toBe(true);
  expect(isLocale("fr-CA")).toBe(false);
  expect(systemLocale({ LC_ALL: "", LC_MESSAGES: "es_AR", LANG: "fr_FR" })).toBe("es");
  expect(systemLocale({ LC_ALL: "C", LANG: "fr_FR" })).toBe("en");
});
