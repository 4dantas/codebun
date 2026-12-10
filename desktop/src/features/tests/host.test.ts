import { expect, test } from "bun:test";
import type { HostContext, Locale } from "../api/host";
import make from "./host";
import type { Notices } from "./shared";

test("test runner errors use the current locale without starting a child", async () => {
  let locale: Locale = "pt";
  const context: Partial<HostContext<Notices>> = {
    locale: () => locale,
    root: () => "/fixture",
    readFile: async () => undefined,
  };
  const { handlers } = await make(context as HostContext<Notices>);
  await expect(handlers.run({ mode: "all" })).rejects.toThrow("Nenhum comando de testes encontrado.");
  locale = "en";
  await expect(handlers.run({ mode: "all" })).rejects.toThrow("No test command found.");
});
