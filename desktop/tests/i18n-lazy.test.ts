import { expect, test } from "bun:test";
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
