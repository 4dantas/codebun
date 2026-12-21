import { expect, test } from "bun:test";
import { locales } from "../../src/i18n";
import { documentT, en as documentLabels } from "../src/contracts/document-i18n";
import { readFileSync } from "node:fs";
import { searchText } from "../src/remote-page/design/search";
import { i18n, loadLocale, t } from "../src/remote-page/i18n/registry";

const source = (name: string) => readFileSync(new URL(`../src/remote-page/i18n/${name}`, import.meta.url), "utf8");

test("the active language can change at run time", async () => {
  i18n.setLocale("en");
  await i18n.ready();
  expect(t("remote.stop")).toBe("Interrupt");
  i18n.setLocale("pt");
  await i18n.ready();
  expect(t("remote.stop")).toBe("Interromper");
  await expect(loadLocale("en")).resolves.toBeUndefined();
});

test("the eager entry points never import a dictionary statically, so each language stays its own chunk", () => {
  for (const file of ["registry.ts", "index.ts"]) {
    const staticImports = source(file).match(/^import\s[^;]*from\s+"\.\/(?!registry)[^"]+";/gm) ?? [];
    expect(staticImports.filter((line) => !line.startsWith("import type"))).toEqual([]);
  }
  for (const locale of locales)
    expect(source("registry.ts")).toContain(`import("./dictionary.${locale}")`);
});

test("every locale loads on demand and keeps the complete remote dictionary", async () => {
  const { en } = await import("../src/remote-page/i18n/dictionary.en");
  const stopLabels = { en: "Interrupt", pt: "Interromper", es: "Interrumpir", fr: "Interrompre", de: "Unterbrechen" };
  try {
    for (const locale of locales) {
      i18n.setLocale(locale);
      await i18n.ready();
      expect(t("remote.stop")).toBe(stopLabels[locale]);
      for (const key of Object.keys(en) as (keyof typeof en)[]) {
        expect(t(key).trim(), key).not.toBe("");
        expect(t(key), key).not.toBe(key);
        expect(t(key).match(/\{\w+\}/g)?.sort(), key).toEqual(en[key].match(/\{\w+\}/g)?.sort());
      }
    }
  } finally {
    i18n.setLocale("pt");
  }
});

test("German fills translated strings and matches sharp S in searches", async () => {
  try {
    i18n.setLocale("de");
    await i18n.ready();
    expect(t("remote.sessionActions", { title: "Grüße" })).toBe("Aktionen für die Sitzung „Grüße“");
    expect(searchText("Straße")).toBe(searchText("STRASSE"));
    expect(searchText("STRAẞE")).toBe("strasse");
  } finally {
    i18n.setLocale("pt");
  }
  expect(searchText("Straße")).toBe("straße");
});

test("document labels keep variables and line breaks in all supported languages", () => {
  for (const locale of locales) {
    const translate = documentT(locale);
    for (const key of Object.keys(documentLabels) as (keyof typeof documentLabels)[]) {
      expect(translate(key).trim(), key).not.toBe("");
      expect(translate(key).match(/\{\w+\}/g)?.sort(), key).toEqual(documentLabels[key].match(/\{\w+\}/g)?.sort());
      expect(translate(key).split("\n").length, key).toBe(documentLabels[key].split("\n").length);
    }
  }
});
