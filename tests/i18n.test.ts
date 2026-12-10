import { test, expect } from "bun:test";
import { detectLocale, translator } from "../src/i18n";

test("translator follows the active locale and fills placeholders", () => {
  const translations = translator({
    pt: { hello: "Olá, {name}", count: "{n} agentes" },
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
