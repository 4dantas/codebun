import catalog from "./theme-catalog.json";

export type ThemeScheme = "dark" | "light";
export type ThemeScope = "global" | "space";
export type ThemeId =
  | "codebun"
  | "codebun-light"
  | "github-light"
  | "solarized-light"
  | "catppuccin-latte"
  | "quiet-light"
  | "one-dark"
  | "tokyo-night"
  | "catppuccin-mocha"
  | "github-dark"
  | "dracula";

export interface ThemeLocalizedText {
  pt: string;
  en: string;
  es?: string;
  fr?: string;
  de?: string;
}

export interface ThemeColors {
  app: string;
  surface: string;
  raised: string;
  overlay: string;
  hover: string;
  active: string;
  fg: string;
  muted: string;
  subtle: string;
  disabled: string;
  "line-subtle": string;
  line: string;
  "line-strong": string;
  accent: string;
  "accent-hover": string;
  "on-accent": string;
  chrome: string;
  "chrome-line": string;
  teal: string;
  error: string;
  success: string;
  warning: string;
  info: string;
  reasoning: string;
  scrim: string;
}

export interface ThemeSyntax {
  keyword: string;
  string: string;
  string2: string;
  number: string;
  comment: string;
  type: string;
  definition: string;
  variable: string;
  variable2: string;
  property: string;
  operator: string;
  punctuation: string;
  deleted: string;
  invalid: string;
  link: string;
}

export interface ThemeTerminal {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  scheme: ThemeScheme;
  builtin: boolean;
  publisher: string;
  version?: string;
  homepage?: string;
  description: ThemeLocalizedText;
  preview: readonly [string, string, string, string, string];
  colors: ThemeColors;
  syntax?: Partial<ThemeSyntax>;
  terminal?: Partial<ThemeTerminal>;
}

export interface ThemeSnapshot {
  active: ThemeId;
  global?: ThemeId;
  space?: ThemeId;
  installed: ThemeId[];
}

export const defaultThemeId: ThemeId = "codebun";
export const workspaceThemeKey = (workspaceId: string) =>
  `theme:workspace:${workspaceId}`;
export const spaceThemeKey = (spaceId: string) => `theme:space:${spaceId}`;

function defineTheme(id: ThemeId, scheme: ThemeScheme, preview: ThemeDefinition["preview"]): ThemeDefinition {
  const { name, builtin, publisher, description, colors, syntax, ...details } = catalog[id];
  const source = "version" in details ? { version: details.version, homepage: details.homepage } : {};
  const terminal = "terminal" in details ? { terminal: details.terminal } : {};
  return { id, name, scheme, builtin, publisher, ...source, description, preview, colors, syntax, ...terminal };
}

export const themes: readonly ThemeDefinition[] = [
  defineTheme("codebun", "dark", ["#08090a", "#101114", "#ece9e2", "#f5f3ee", "#a5a7ab"]),
  defineTheme("codebun-light", "light", ["#f5f7fa", "#ffffff", "#18181b", "#101828", "#475467"]),
  defineTheme("github-light", "light", ["#f6f8fa", "#ffffff", "#0969da", "#1f2328", "#cf222e"]),
  defineTheme("solarized-light", "light", ["#fdf6e3", "#eee8d5", "#1b6ca8", "#2aa198", "#859900"]),
  defineTheme("catppuccin-latte", "light", ["#eff1f5", "#e6e9ef", "#1e66f5", "#8839ef", "#40a02b"]),
  defineTheme("quiet-light", "light", ["#f5f5f5", "#ffffff", "#7a3e9d", "#448c27", "#325cc0"]),
  defineTheme("one-dark", "dark", ["#21252b", "#282c34", "#61afef", "#c678dd", "#98c379"]),
  defineTheme("tokyo-night", "dark", ["#16161e", "#1a1b26", "#7aa2f7", "#bb9af7", "#9ece6a"]),
  defineTheme("catppuccin-mocha", "dark", ["#181825", "#1e1e2e", "#89b4fa", "#cba6f7", "#a6e3a1"]),
  defineTheme("github-dark", "dark", ["#0d1117", "#161b22", "#58a6ff", "#e6edf3", "#ff7b72"]),
  defineTheme("dracula", "dark", ["#282a36", "#bd93f9", "#ff79c6", "#50fa7b", "#8be9fd"]),
];

export const builtinThemes: readonly ThemeDefinition[] = themes.filter(
  (theme) => theme.builtin,
);
export const extensionThemes: readonly ThemeDefinition[] = themes.filter(
  (theme) => !theme.builtin,
);

const themesById = new Map<string, ThemeDefinition>(
  themes.map((theme) => [theme.id, theme]),
);
const defaultTheme = themesById.get(defaultThemeId)!;

export function isThemeId(candidateId: unknown): candidateId is ThemeId {
  return typeof candidateId === "string" && themesById.has(candidateId);
}

export function isBuiltinTheme(candidateId: unknown): candidateId is ThemeId {
  return (
    typeof candidateId === "string" &&
    themesById.get(candidateId)?.builtin === true
  );
}

export function themeById(id: unknown): ThemeDefinition {
  return (
    (typeof id === "string" ? themesById.get(id) : undefined) ?? defaultTheme
  );
}
