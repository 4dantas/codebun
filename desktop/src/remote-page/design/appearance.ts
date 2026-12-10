import { defaultIconPackId, type IconPackId } from "../../contracts/extensions";
import {
  defaultThemeId,
  isThemeId,
  themeById,
  type ThemeId,
} from "../../contracts/themes";
import type { Snapshot } from "../../contracts/protocol";
import { selectIconPack } from "./icon-packs/store";

const appearanceStorageKey = "codebun.appearance";

function readStoredTheme(): ThemeId {
  try {
    const stored = localStorage.getItem(appearanceStorageKey);
    if (stored === null) return defaultThemeId;
    const appearance: unknown = JSON.parse(stored);
    const theme = appearance && typeof appearance === "object" && "theme" in appearance
      ? appearance.theme
      : appearance;
    return isThemeId(theme) ? theme : defaultThemeId;
  } catch {
    return defaultThemeId;
  }
}

function storeTheme(theme: ThemeId) {
  try {
    localStorage.setItem(appearanceStorageKey, JSON.stringify(theme));
  } catch {}
}

let activeTheme = readStoredTheme();
let hostIconPack: IconPackId = defaultIconPackId;
const reducedMotionQuery =
  typeof matchMedia === "function"
    ? matchMedia("(prefers-reduced-motion: reduce)")
    : undefined;

function applyMotionPreference() {
  document.documentElement.classList.toggle(
    "still",
    reducedMotionQuery?.matches === true,
  );
}

function applyWindowActivity() {
  document.documentElement.classList.toggle(
    "window-inactive",
    document.hidden || !document.hasFocus(),
  );
}

function applyTheme(themeId: ThemeId) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const theme = themeById(themeId);
  root.dataset.theme = theme.scheme;
  root.classList.toggle("dark", theme.scheme === "dark");
  root.style.colorScheme = theme.scheme;
  for (const [color, hex] of Object.entries(theme.colors)) {
    if (themeId === defaultThemeId) root.style.removeProperty(`--color-${color}`);
    else root.style.setProperty(`--color-${color}`, hex);
  }
}

function followHostIconPack(iconPack: IconPackId | undefined) {
  const nextPack = iconPack === "solar" ? "solar" : defaultIconPackId;
  if (nextPack === hostIconPack) return;
  hostIconPack = nextPack;
  void selectIconPack(nextPack).catch((error) => {
    if (hostIconPack === nextPack) hostIconPack = defaultIconPackId;
    console.error("Icon pack failed to load", error);
  });
}

export function followHostAppearance(
  snapshot: Partial<Pick<Snapshot, "iconPacks" | "themes" | "conversation">> | undefined,
) {
  followHostIconPack(snapshot?.iconPacks?.active);
  const nextTheme = snapshot?.themes?.active;
  if (!isThemeId(nextTheme) || nextTheme === activeTheme) return;
  activeTheme = nextTheme;
  storeTheme(activeTheme);
  applyTheme(activeTheme);
}

if (
  typeof window !== "undefined" &&
  typeof window.addEventListener === "function"
) {
  window.addEventListener("focus", applyWindowActivity);
  window.addEventListener("blur", applyWindowActivity);
  document.addEventListener("visibilitychange", applyWindowActivity);
  reducedMotionQuery?.addEventListener("change", applyMotionPreference);
  applyWindowActivity();
}

applyTheme(activeTheme);
if (typeof document !== "undefined") applyMotionPreference();
