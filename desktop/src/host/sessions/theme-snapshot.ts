import type { Preferences } from "../../../../src/ports/persistence";
import {
  defaultThemeId,
  extensionThemes,
  isBuiltinTheme,
  isThemeId,
  spaceThemeKey,
  workspaceThemeKey,
  type ThemeId,
  type ThemeSnapshot,
} from "../../contracts/themes";
import { projectSpace, readSpaces } from "./project-spaces";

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
  const spaceThemeId = workspaceId
    ? availableThemeId(
        store.preference(currentSpaceThemeKey(store, workspaceId)) ??
          store.preference(workspaceThemeKey(workspaceId)),
      )
    : undefined;
  return {
    active: spaceThemeId ?? globalThemeId,
    global: globalThemeId,
    ...(spaceThemeId ? { space: spaceThemeId } : {}),
    installed,
  };
}

export const currentSpaceThemeKey = (store: Preferences, workspaceId: string) =>
  spaceThemeKey(projectSpace(readSpaces(store), workspaceId));
