import { expect, test } from "bun:test";
import { extensionThemes, isThemeId, themeById, themes } from "../src/contracts/themes";

test("catalogue: built-in dark & light IDE themes are available while dracula remains an extension", () => {
  expect(themes.map((theme) => [theme.id, theme.builtin])).toEqual([
    ["codebun", true],
    ["codebun-light", true],
    ["github-light", true],
    ["solarized-light", true],
    ["catppuccin-latte", true],
    ["quiet-light", true],
    ["one-dark", true],
    ["tokyo-night", true],
    ["catppuccin-mocha", true],
    ["github-dark", true],
    ["dracula", false],
  ]);
  expect(extensionThemes.map((theme) => theme.id)).toEqual(["dracula"]);
  expect(themeById("codebun-light").scheme).toBe("light");
  expect(themeById("github-light").scheme).toBe("light");
  const dracula = themeById("dracula");
  const { colors, syntax, terminal } = dracula;
  expect(dracula.publisher).toBe("CodeBun");
  expect([colors.app, colors.surface, colors.fg, colors.accent, colors.reasoning, colors.success, colors.warning, colors.info, colors.error]).toEqual([
    "#282a36", "#21222c", "#f8f8f2", "#bd93f9", "#ff79c6", "#50fa7b", "#ffb86c", "#8be9fd", "#ff5555",
  ]);
  expect(syntax?.string).toBe("#f1fa8c");
  expect(terminal?.yellow).toBe("#f1fa8c");
  expect(terminal?.background).not.toBe(terminal?.black);
});

test("isThemeId and themeById: unknown ids fall back to codebun", () => {
  expect([isThemeId("codebun"), isThemeId("dracula"), isThemeId("nope"), isThemeId(undefined)]).toEqual([true, true, false, false]);
  expect(themeById("dracula").id).toBe("dracula");
  for (const unknown of ["nope", undefined, 42, null]) expect(themeById(unknown).id).toBe("codebun");
});
