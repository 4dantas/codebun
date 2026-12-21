import { expect, test } from "bun:test";
import { commandSuggestions, slashCommandCatalog, slashCommands } from "../src/presentation/commands/slash-commands";

test("slash suggestions filter canonical commands and leave arguments or pasted text alone", () => {
  expect(commandSuggestions("/")).toHaveLength(slashCommands().length);
  expect(commandSuggestions("/ag").map((item) => item.name)).toEqual([
    "/agent",
    "/agents",
  ]);
  expect(commandSuggestions("/skill").map((item) => item.name)).toEqual([
    "/skill",
    "/skills",
  ]);
  expect(commandSuggestions("/EFFORT").map((item) => item.name)).toEqual([
    "/effort",
  ]);
  for (const text of [
    "",
    "Please /agent",
    " /agent",
    "/agent ",
    "/agent claude",
    "/agent\n",
    "/ag\t",
    "/unknown",
  ])
    expect(commandSuggestions(text)).toEqual([]);
  for (const name of ["/login", "/new", "/quit"])
    expect(slashCommands().find((item) => item.name === name)?.behavior).toBe(
      "explicit",
    );
  for (const name of [
    "/diff",
    "/message",
    "/stop",
    "/review",
    "/skill",
    "/search",
  ])
    expect(slashCommands().find((item) => item.name === name)?.behavior).toBe(
      "argument",
    );
  expect(
    slashCommands().find((item) => item.name === "/diff")?.argumentHint,
  ).toBe("ID");
});

test("commands with no desktop action are not offered", () => {
  const names = slashCommands(true).map((item) => item.name);
  for (const name of ["/ide", "/exit", "/voice"]) expect(names).not.toContain(name);
});

test("the desktop catalog includes all locales and takes agent hints from its caller", () => {
  const { commands } = slashCommandCatalog(["claude", "codex"]);
  expect(commands.map((command) => command.name)).toEqual(slashCommands(true).map((command) => command.name));
  expect(slashCommands().some((command) => command.name === "/btw")).toBe(false);
  expect(commands.find((command) => command.name === "/agent")?.argumentHint).toEqual({
    pt: "claude|codex",
    en: "claude|codex",
    es: "claude|codex",
    fr: "claude|codex",
    de: "claude|codex",
  });
  expect(commands.find((command) => command.name === "/skills")).toEqual({
    name: "/skills",
    description: { pt: "Buscar uma skill para usar no chat", en: "Search for a skill to use in the chat", es: "Buscar una habilidad para usar en el chat", fr: "Rechercher une compétence à utiliser dans le chat", de: "Skill für den Chat suchen" },
    argumentHint: { pt: "busca", en: "search", es: "buscar", fr: "recherche", de: "Suche" },
    opensMenu: false,
    showInPalette: true,
  });
});
