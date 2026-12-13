import { expect, test } from "bun:test";
import { documentT, en as documentLabels } from "../src/contracts/document-i18n";
import { readFileSync } from "node:fs";
import { i18n, loadLocale, t } from "../src/remote-page/i18n/registry";

const source = (name: string) => readFileSync(new URL(`../src/remote-page/i18n/${name}`, import.meta.url), "utf8");

test("the active language can change at run time", () => {
  i18n.setLocale("en");
  expect(t("remote.stop")).toBe("Interrupt");
  i18n.setLocale("pt");
  expect(t("remote.stop")).toBe("Interromper");
  expect(loadLocale("en")).resolves.toBeUndefined();
});

test("the eager entry points never import a dictionary statically, so each language stays its own chunk", () => {
  for (const file of ["registry.ts", "index.ts"]) {
    const staticImports = source(file).match(/^import\s[^;]*from\s+"\.\/(?!registry)[^"]+";/gm) ?? [];
    expect(staticImports.filter((line) => !line.startsWith("import type"))).toEqual([]);
  }
  expect(source("registry.ts")).toContain('import("./dictionary.pt")');
  expect(source("registry.ts")).toContain('import("./dictionary.en")');
});

test("Spanish and French load on demand and keep the complete remote dictionary", async () => {
  const { en } = await import("../src/remote-page/i18n/dictionary.en");
  try {
    for (const locale of ["es", "fr"] as const) {
      i18n.setLocale(locale);
      await i18n.ready();
      expect(t("remote.stop")).toBe(locale === "es" ? "Interrumpir" : "Interrompre");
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

test("document labels keep variables and line breaks in both new languages", () => {
  for (const locale of ["es", "fr"] as const) {
    const translate = documentT(locale);
    for (const key of Object.keys(documentLabels) as (keyof typeof documentLabels)[]) {
      expect(translate(key).trim(), key).not.toBe("");
      expect(translate(key).match(/\{\w+\}/g)?.sort(), key).toEqual(documentLabels[key].match(/\{\w+\}/g)?.sort());
      expect(translate(key).split("\n").length, key).toBe(documentLabels[key].split("\n").length);
    }
  }
});
