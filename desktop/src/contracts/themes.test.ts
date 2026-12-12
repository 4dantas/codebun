import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import {
  builtinThemes,
  defaultThemeId,
  extensionThemes,
  isBuiltinTheme,
  isThemeId,
  themeById,
  themes,
} from "./themes";

function luminance(hex: string): number {
  const hexDigits = hex.replace("#", "");
  const linearChannels = [0, 2, 4].map((offset) => {
    const channel =
      Number.parseInt(hexDigits.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return (
    0.2126 * linearChannels[0]! +
    0.7152 * linearChannels[1]! +
    0.0722 * linearChannels[2]!
  );
}

function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const foregroundLuminance = luminance(foregroundHex);
  const backgroundLuminance = luminance(backgroundHex);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

test("builtin themes include rich light and dark variations while keeping Dracula as extension", () => {
  const lightThemes = builtinThemes.filter((theme) => theme.scheme === "light");
  const darkThemes = builtinThemes.filter((theme) => theme.scheme === "dark");

  expect(builtinThemes.length).toBeGreaterThanOrEqual(9);
  expect(lightThemes.map((theme) => theme.id)).toContain("codebun-light");
  expect(lightThemes.map((theme) => theme.id)).toContain("github-light");
  expect(lightThemes.map((theme) => theme.id)).toContain("solarized-light");
  expect(lightThemes.map((theme) => theme.id)).toContain("catppuccin-latte");
  expect(lightThemes.map((theme) => theme.id)).toContain("quiet-light");
  expect(darkThemes.map((theme) => theme.id)).toContain("codebun");
  expect(darkThemes.map((theme) => theme.id)).toContain("one-dark");
  expect(darkThemes.map((theme) => theme.id)).toContain("tokyo-night");
  expect(extensionThemes.map((theme) => theme.id)).toEqual(["dracula"]);
  expect(isBuiltinTheme("codebun")).toBe(true);
  expect(isBuiltinTheme("codebun-light")).toBe(true);
  expect(isBuiltinTheme("dracula")).toBe(false);
  expect(isThemeId("github-light")).toBe(true);
  expect(themeById("unknown").id).toBe(defaultThemeId);
});

test("every theme satisfies scheme luminance and WCAG AA text/accent contrast", () => {
  for (const theme of themes) {
    const surfaceLuminance = luminance(theme.colors.surface);
    const appLuminance = luminance(theme.colors.app);
    if (theme.scheme === "light") {
      expect(surfaceLuminance).toBeGreaterThan(0.65);
      expect(appLuminance).toBeGreaterThan(0.65);
    } else {
      expect(surfaceLuminance).toBeLessThan(0.15);
      expect(appLuminance).toBeLessThan(0.15);
    }

    expect(
      contrastRatio(theme.colors.fg, theme.colors.surface),
    ).toBeGreaterThanOrEqual(7);
    expect(
      contrastRatio(theme.colors.fg, theme.colors.app),
    ).toBeGreaterThanOrEqual(7);
    expect(
      contrastRatio(theme.colors.fg, theme.colors.raised),
    ).toBeGreaterThanOrEqual(6.5);
    expect(
      contrastRatio(theme.colors.muted, theme.colors.surface),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(theme.colors["on-accent"], theme.colors.accent),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(theme.colors.accent, theme.colors.chrome),
    ).toBeGreaterThanOrEqual(4.5);

    if (theme.id !== defaultThemeId) {
      expect(theme.syntax).toBeDefined();
      expect(theme.terminal).toBeDefined();
    }
  }
});

test("each editor theme distinguishes functions, variables and classes", () => {
  for (const theme of themes) {
    const colors = [theme.syntax?.definition, theme.syntax?.variable, theme.syntax?.type];
    for (const color of colors) expect(color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(new Set(colors).size).toBe(colors.length);
  }
});

const SUBTLE_TEXT_BACKGROUNDS = ["app", "surface", "raised", "overlay", "chrome"] as const;

test("helper text stays legible on reading surfaces and selected suggestions", () => {
  for (const theme of themes) {
    for (const background of SUBTLE_TEXT_BACKGROUNDS) {
      expect(
        contrastRatio(theme.colors.subtle, theme.colors[background]),
        `${theme.id} subtle on ${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    for (const background of ["raised", "hover"] as const) {
      expect(
        contrastRatio(theme.colors.muted, theme.colors[background]),
        `${theme.id} muted on ${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(theme.colors.subtle, theme.colors.surface)).toBeLessThan(
      contrastRatio(theme.colors.muted, theme.colors.surface),
    );
  }
});

test("default theme subtle color matches the native and remote page defaults", () => {
  const defaultTheme = themeById(defaultThemeId);
  const nativeThemes = JSON.parse(
    readFileSync(new URL("../../native/assets/themes/codebun.json", import.meta.url), "utf8"),
  );
  const remotePageCss = readFileSync(
    new URL("../remote-page/design/index.css", import.meta.url),
    "utf8",
  );
  const nativeThemeSource = readFileSync(
    new URL("../../native/src/design/theme.rs", import.meta.url),
    "utf8",
  );
  const subtleHex = defaultTheme.colors.subtle;
  expect(nativeThemes[defaultTheme.scheme].subtle).toBe(subtleHex);
  expect(nativeThemes.light.subtle).toBe(themeById("codebun-light").colors.subtle);
  expect(remotePageCss).toContain(`--color-subtle: ${subtleHex};`);
  expect(nativeThemeSource).toContain(`subtle: color(0x${subtleHex.slice(1)})`);
});
