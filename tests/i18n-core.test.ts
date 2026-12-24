import { createCoordinator } from "../src/composition/local-coordinator";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { coreLocale, setCoreLocale, t } from "../src/i18n/core";
import { en } from "../src/i18n/core.en";
import { es } from "../src/i18n/core.es";
import { de } from "../src/i18n/core.de";
import { fr } from "../src/i18n/core.fr";
import { pt } from "../src/i18n/core.pt";
import { Store } from "../src/adapters/storage/store";
import { stepLabel } from "../src/presentation/activity";
import { runLocalCommand as command } from "../src/composition/local-commands";
import type { Modal } from "../src/presentation/commands/commands";
import { composeMessage, splitReferences } from "../src/adapters/workspace/composer-content";
import { slashCommands } from "../src/presentation/commands/slash-commands";
import { formatDateTime as when } from "../src/presentation/format";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture } from "./helpers";

afterEach(() => setCoreLocale("pt"));

const translationKeys = Object.keys(pt) as (keyof typeof pt)[];
const placeholders = (text: string) =>
  [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

test("every core text has an English version with the same placeholders", () => {
  expect(Object.keys(en).sort()).toEqual([...translationKeys].sort());
  for (const key of translationKeys) {
    expect(en[key].trim(), key).not.toBe("");
    expect(placeholders(en[key]), key).toEqual(placeholders(pt[key]));
  }
  const identicalTranslations = translationKeys.filter((key) => en[key] === pt[key]);
  expect(identicalTranslations.length).toBeLessThan(translationKeys.length / 20);
  for (const key of [
    "state.idle",
    "core.invalidLimits",
    "cmd.help",
    "cmd.notFound",
    "slash.help",
    "composer.references",
    "store.sessionHeld",
  ] as const)
    expect(en[key], key).not.toBe(pt[key]);
});

for (const [language, messages] of Object.entries({ es, fr, de })) {
  test(`the ${language} catalog preserves every variable and command`, () => {
    expect(Object.keys(messages).sort()).toEqual([...translationKeys].sort());
    for (const key of translationKeys) {
      expect(messages[key].trim(), key).not.toBe("");
      expect(placeholders(messages[key]), key).toEqual(placeholders(pt[key]));
      expect(messages[key], key).not.toMatch(/<unk>|▁/);
      for (const identifier of en[key].match(/\b\w+_\w+(?:=\w+)?\b/g) ?? [])
        expect(messages[key], key).toContain(identifier);
    }
    expect(messages["cmd.help"].match(/Ctrl\+[^ ,·]+/g)).toEqual(en["cmd.help"].match(/Ctrl\+[^ ,·]+/g));
    expect(messages["cmd.help"]).not.toBe(en["cmd.help"]);
  });
}

test("English texts keep the words that error handling matches on", () => {
  for (const key of ["rpc.timeout", "settings.timeout"] as const)
    expect(en[key]).toMatch(/timed? ?out/i);
  const authErrorPattern =
    /auth[_ -]?required|authentication[_ -]?(?:required|error)|not[_ -]?(?:logged|signed)[_ -]?in|please (?:run|use) [^\n]*\/login|unauthenticated|login required|sign.?in required/i;
  for (const key of translationKeys) expect(en[key], key).not.toMatch(authErrorPattern);
});

test("shared UI helpers follow the active locale and return to Portuguese", () => {
  const isoTimestamp = "2026-03-09T15:04:00";
  const portuguese = {
    date: when(isoTimestamp),
    slash: slashCommands().map((shortcut) => shortcut.description),
    step: stepLabel({
      title: "Read",
      state: "running",
      kind: "read",
      target: "a.ts",
    }),
  };
  expect(portuguese.date).toStartWith("9 de mar. de 2026");
  expect(portuguese.slash).toContain("Comandos e atalhos");
  expect(portuguese.step).toBe("Lendo a.ts");

  setCoreLocale("en");
  expect(coreLocale()).toBe("en");
  expect(when(isoTimestamp)).toStartWith("Mar 9, 2026");
  const english = slashCommands();
  expect(english.find((shortcut) => shortcut.name === "/help")!.description).toBe(
    "Commands and shortcuts",
  );
  expect(english.find((shortcut) => shortcut.name === "/model")!.argumentHint).toBe(
    "model",
  );
  for (const [index, shortcut] of english.entries())
    expect(shortcut.description, shortcut.name).not.toBe(portuguese.slash[index]);
  expect(
    stepLabel({ title: "Read", state: "done", kind: "read", target: "a.ts" }),
  ).toBe("Read a.ts");

  setCoreLocale("pt");
  expect({
    date: when(isoTimestamp),
    slash: slashCommands().map((shortcut) => shortcut.description),
    step: stepLabel({
      title: "Read",
      state: "running",
      kind: "read",
      target: "a.ts",
    }),
  }).toEqual(portuguese);
});

test("a message composed in one language still splits after the language changes", () => {
  const files = [
    { id: "1", kind: "file" as const, name: "a.ts", path: "/repo/a.ts" },
  ];
  expect(splitReferences("Veja\n\nArquivos referenciados:\n- /repo/a.ts")).toEqual({ text: "Veja", files: ["/repo/a.ts"] });
  const portuguese = composeMessage("veja", files);
  expect(portuguese).toContain("Arquivos de referência");
  setCoreLocale("de");
  const german = composeMessage("prüfen", files);
  expect(german).toContain("Referenzdateien");
  setCoreLocale("en");
  expect(splitReferences(german)).toEqual({ text: "prüfen", files: ["/repo/a.ts"] });
  const english = composeMessage("look", files);
  expect(english).toContain("Reference files (read as needed):");
  expect(splitReferences(portuguese)).toEqual({
    text: "veja",
    files: ["/repo/a.ts"],
  });
  setCoreLocale("pt");
  expect(splitReferences(english)).toEqual({
    text: "look",
    files: ["/repo/a.ts"],
  });
});

test("the coordinator and its commands answer in the active locale", async () => {
  const repositoryFixture = await fixture();
  const core = createCoordinator(
    new Store(join(repositoryFixture.directory, "state/db")),
    await loadWorkspace(repositoryFixture.repo),
    fakeAdapters(),
  );
  const modals: Modal[] = [];
  const interfaceActions = {
    modal: (modal: Modal) => {
      modals.push(modal);
    },
    selectTask: () => {},
    open: async () => {},
    quit: async () => {},
    login: async () => {},
    files: () => {},
  };
  const openHelpMenu = async () => {
    await command(core, "/help", interfaceActions);
    return modals.at(-1)!;
  };
  try {
    expect(core.notice).toBe("Pronto");
    expect(core.conversation.title).toBe("Nova conversa");
    expect(() => core.setLimits({ maxActors: 99 })).toThrow(
      /Limites inválidos/,
    );
    const portuguese = await openHelpMenu();
    expect(portuguese.title).toBe("Comandos CodeBun");
    expect(portuguese.text).toContain("Abrir o login oficial");

    setCoreLocale("en");
    expect(() => core.setLimits({ maxActors: 99 })).toThrow(
      "Invalid limits: agents 1–32; delegation levels 0–8.",
    );
    expect(() => core.actor("gone")).toThrow("Unknown or finished agent.");
    await expect(command(core, "/nope", interfaceActions)).rejects.toThrow(
      "Command not found. Use /help.",
    );
    await expect(command(core, "/stop", interfaceActions)).rejects.toThrow("Use /stop ID.");
    await expect(command(core, "/stop x", interfaceActions)).rejects.toThrow(
      "Task not found.",
    );
    const english = await openHelpMenu();
    expect(english.title).toBe("CodeBun commands");
    expect(english.text).toContain("/login codex|claude|antigravity|cursor|opencode|acp:qwen-code|acp:kimi-code  Open");
    expect(english.text!.split("\n")).toHaveLength(
      portuguese.text!.split("\n").length,
    );
    await command(core, "/mode", interfaceActions);
    expect(modals.at(-1)!.title).toBe("Work mode");
    await core.send("first message\n\nsecond line");
    expect(core.conversation.title).toBe("first message second line");
    expect(core.notice).toBe("Ready");

    setCoreLocale("pt");
    expect(await openHelpMenu()).toEqual(portuguese);
    expect(() => core.setLimits({ maxActors: 99 })).toThrow(
      t("core.invalidLimits"),
    );
    expect(t("core.invalidLimits")).toStartWith("Limites inválidos");
  } finally {
    await core.shutdown();
    await repositoryFixture.cleanup();
  }
});
