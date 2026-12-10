import type { Preferences } from "../../../../src/ports/persistence";
import {
  defaultThemeId,
  extensionThemes,
  isBuiltinTheme,
  isThemeId,
  workspaceThemeKey,
  type ThemeId,
  type ThemeSnapshot,
} from "../../contracts/themes";

export const activeThemePreference = "theme:active";
export const installedThemePreference = (themeId: ThemeId) =>
  `theme:installed:${themeId}`;

export function themeSnapshot(
  store: Preferences,
  workspaceId: string | undefined,
): ThemeSnapshot {
  const installed = extensionThemes
    .filter(
      (theme) => store.preference(installedThemePreference(theme.id)) === "1",
    )
    .map((theme) => theme.id);
  const availableThemeId = (
    themeId: string | undefined,
  ): ThemeId | undefined =>
    isThemeId(themeId) &&
    (isBuiltinTheme(themeId) || installed.includes(themeId))
      ? themeId
      : undefined;
  const globalThemeId =
    availableThemeId(store.preference(activeThemePreference)) ?? defaultThemeId;
  const workspaceThemeId = workspaceId
    ? availableThemeId(store.preference(workspaceThemeKey(workspaceId)))
    : undefined;
  return {
    active: workspaceThemeId ?? globalThemeId,
    global: globalThemeId,
    ...(workspaceThemeId ? { workspace: workspaceThemeId } : {}),
    installed,
  };
}
