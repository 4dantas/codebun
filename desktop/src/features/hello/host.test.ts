import { expect, test } from "bun:test";
import type { HostContext, Locale } from "../api/host";
import make from "./host";
import type { Notices } from "./shared";

test("greetings use the current locale and fall back to the workspace name", async () => {
  let locale: Locale = "pt";
  let count: string | undefined;
  const context: Partial<HostContext<Notices>> = {
    locale: () => locale,
    workspace: () => ({
      id: "fixture",
      name: "Fixture",
      activeRootId: "root",
      folders: [{ id: "root", name: "Fixture", path: "/fixture", available: true }],
    }),
    preference: () => count,
    setPreference: (_, value) => { count = value; },
    emit: () => {},
  };
  const { handlers } = await make(context as HostContext<Notices>);
  expect(await handlers.greet({ name: "  Ana  " })).toEqual({ text: "Olá, Ana!", count: 1 });
  locale = "en";
  expect(await handlers.greet({ name: "" })).toEqual({ text: "Hello, Fixture!", count: 2 });
});
