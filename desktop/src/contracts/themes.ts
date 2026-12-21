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

const codebunTheme: ThemeDefinition = {
  id: "codebun",
  name: "CodeBun",
  scheme: "dark",
  builtin: true,
  publisher: "CodeBun",
  description: {
    pt: "Tema escuro padrão do CodeBun.",
    en: "CodeBun's default dark theme.",
    es: "Tema oscuro predeterminado de CodeBun.",
    fr: "Thème sombre par défaut de CodeBun.",
    de: "Dunkles Standardtheme von CodeBun.",
  },
  preview: ["#08090a", "#101114", "#ece9e2", "#f5f3ee", "#a5a7ab"],
  colors: {
    app: "#08090a",
    surface: "#101114",
    raised: "#17181b",
    overlay: "#1b1c20",
    hover: "#212327",
    active: "#2a2c31",
    fg: "#f5f3ee",
    muted: "#a5a7ab",
    subtle: "#8b8d92",
    disabled: "#5c5e63",
    "line-subtle": "#1a1b1e",
    line: "#26282c",
    "line-strong": "#3b3d43",
    accent: "#ece9e2",
    "accent-hover": "#ffffff",
    "on-accent": "#08090a",
    chrome: "#1d1f23",
    "chrome-line": "#6f7279",
    teal: "#b1b3b7",
    error: "#ff7a85",
    success: "#8fd694",
    warning: "#ffb627",
    info: "#7db8f7",
    reasoning: "#b1b3b7",
    scrim: "rgb(0 0 0 / 0.7)",
  },
  syntax: {
    keyword: "#cf9fff",
    string: "#8fd694",
    string2: "#ffbc81",
    number: "#ffac87",
    comment: "#8f9197",
    type: "#7cdbce",
    definition: "#7db8f7",
    variable: "#f5f3ee",
    variable2: "#f4bd76",
    property: "#c3b2eb",
    operator: "#bfc0c4",
    punctuation: "#a5a7ab",
    deleted: "#ff7a85",
    invalid: "#ff7a85",
    link: "#7db8f7",
  },
};

const codebunLightTheme: ThemeDefinition = {
  id: "codebun-light",
  name: "CodeBun Light",
  scheme: "light",
  builtin: true,
  publisher: "CodeBun",
  description: {
    pt: "Tema claro padrão do CodeBun, com superfícies neutras e alto contraste.",
    en: "CodeBun's default light theme with crisp neutral surfaces.",
    es: "Tema claro predeterminado de CodeBun con tonos neutros.",
    fr: "Thème clair par défaut de CodeBun aux tons neutres.",
    de: "Helles Standardtheme von CodeBun mit klaren, neutralen Flächen.",
  },
  preview: ["#f5f7fa", "#ffffff", "#18181b", "#101828", "#475467"],
  colors: {
    app: "#f5f7fa",
    surface: "#ffffff",
    raised: "#eef2f6",
    overlay: "#ffffff",
    hover: "#e5ebf1",
    active: "#dae2eb",
    fg: "#101828",
    muted: "#475467",
    subtle: "#606a7e",
    disabled: "#98a2b3",
    "line-subtle": "#e4e7ec",
    line: "#d0d5dd",
    "line-strong": "#98a2b3",
    accent: "#18181b",
    "accent-hover": "#09090b",
    "on-accent": "#ffffff",
    chrome: "#e6ecf3",
    "chrome-line": "#94a3b8",
    teal: "#475569",
    error: "#d92d20",
    success: "#15803d",
    warning: "#c2410c",
    info: "#1d4ed8",
    reasoning: "#6d28d9",
    scrim: "rgb(15 23 42 / 0.36)",
  },
  syntax: {
    keyword: "#7c3aed",
    string: "#15803d",
    string2: "#b45309",
    number: "#1d4ed8",
    comment: "#64748b",
    type: "#0f766e",
    definition: "#1e40af",
    variable: "#101828",
    variable2: "#9a3412",
    property: "#0369a1",
    operator: "#475467",
    punctuation: "#475467",
    deleted: "#d92d20",
    invalid: "#b91c1c",
    link: "#1d4ed8",
  },
  terminal: {
    background: "#ffffff",
    foreground: "#101828",
    cursor: "#18181b",
    cursorAccent: "#ffffff",
    selectionBackground: "#cbd5e1",
    black: "#1e293b",
    red: "#dc2626",
    green: "#16a34a",
    yellow: "#ca8a04",
    blue: "#2563eb",
    magenta: "#7c3aed",
    cyan: "#0891b2",
    white: "#f1f5f9",
    brightBlack: "#475569",
    brightRed: "#ef4444",
    brightGreen: "#15803d",
    brightYellow: "#d97706",
    brightBlue: "#1d4ed8",
    brightMagenta: "#6d28d9",
    brightCyan: "#0e7490",
    brightWhite: "#ffffff",
  },
};

const githubLightTheme: ThemeDefinition = {
  id: "github-light",
  name: "GitHub Light",
  scheme: "light",
  builtin: true,
  publisher: "GitHub",
  description: {
    pt: "Tema claro inspirado no GitHub Default Light.",
    en: "Crisp light IDE theme inspired by GitHub Light Default.",
    es: "Tema claro inspirado en GitHub Light Default.",
    fr: "Thème clair inspiré de GitHub Light Default.",
    de: "Helles IDE-Theme nach dem Vorbild von GitHub Light Default.",
  },
  preview: ["#f6f8fa", "#ffffff", "#0969da", "#1f2328", "#cf222e"],
  colors: {
    app: "#f6f8fa",
    surface: "#ffffff",
    raised: "#f0f3f6",
    overlay: "#ffffff",
    hover: "#eaeef2",
    active: "#dfe5ec",
    fg: "#1f2328",
    muted: "#57606a",
    subtle: "#656e77",
    disabled: "#8c959f",
    "line-subtle": "#e6ebf1",
    line: "#d0d7de",
    "line-strong": "#afb8c1",
    accent: "#0969da",
    "accent-hover": "#0550ae",
    "on-accent": "#ffffff",
    chrome: "#ddf4ff",
    "chrome-line": "#54aeff",
    teal: "#1b7c83",
    error: "#cf222e",
    success: "#1a7f37",
    warning: "#9a6700",
    info: "#0969da",
    reasoning: "#8250df",
    scrim: "rgb(31 35 40 / 0.34)",
  },
  syntax: {
    keyword: "#cf222e",
    string: "#0a3069",
    string2: "#116329",
    number: "#0550ae",
    comment: "#6e7781",
    type: "#953800",
    definition: "#8250df",
    variable: "#1f2328",
    variable2: "#953800",
    property: "#0550ae",
    operator: "#cf222e",
    punctuation: "#57606a",
    deleted: "#cf222e",
    invalid: "#a40e26",
    link: "#0969da",
  },
  terminal: {
    background: "#ffffff",
    foreground: "#1f2328",
    cursor: "#0969da",
    cursorAccent: "#ffffff",
    selectionBackground: "#b6e3ff",
    black: "#24292f",
    red: "#cf222e",
    green: "#116329",
    yellow: "#4d2d00",
    blue: "#0969da",
    magenta: "#8250df",
    cyan: "#1b7c83",
    white: "#eaeef2",
    brightBlack: "#57606a",
    brightRed: "#a40e26",
    brightGreen: "#1a7f37",
    brightYellow: "#633c01",
    brightBlue: "#218bff",
    brightMagenta: "#a475f9",
    brightCyan: "#3192aa",
    brightWhite: "#ffffff",
  },
};

const solarizedLightTheme: ThemeDefinition = {
  id: "solarized-light",
  name: "Solarized Light",
  scheme: "light",
  builtin: true,
  publisher: "Ethan Schoonover",
  description: {
    pt: "Paleta Solarized clara e quente para leitura confortável durante o dia.",
    en: "Warm Solarized light palette tuned for long daylight reading sessions.",
    es: "Paleta clara y cálida de Solarized para largas sesiones de lectura.",
    fr: "Palette claire et chaleureuse de Solarized pour les longues séances de lecture.",
    de: "Warme, helle Solarized-Farben für längeres Lesen bei Tageslicht.",
  },
  preview: ["#fdf6e3", "#eee8d5", "#1b6ca8", "#2aa198", "#859900"],
  colors: {
    app: "#f8f1dc",
    surface: "#fdf6e3",
    raised: "#eee8d5",
    overlay: "#fdf6e3",
    hover: "#e6dfc9",
    active: "#dcd4bc",
    fg: "#3a4b52",
    muted: "#4a5f66",
    subtle: "#546870",
    disabled: "#93a1a1",
    "line-subtle": "#e6dfc9",
    line: "#d3cbb7",
    "line-strong": "#b6ae99",
    accent: "#175e96",
    "accent-hover": "#124b78",
    "on-accent": "#fdf6e3",
    chrome: "#e9e3ce",
    "chrome-line": "#8cb6d6",
    teal: "#1f7d76",
    error: "#c92b27",
    success: "#5f7d00",
    warning: "#b56500",
    info: "#1b6ca8",
    reasoning: "#6c71c4",
    scrim: "rgb(45 55 58 / 0.34)",
  },
  syntax: {
    keyword: "#5f7d00",
    string: "#1f7d76",
    string2: "#b56500",
    number: "#c02e75",
    comment: "#7d8f96",
    type: "#a67500",
    definition: "#1b6ca8",
    variable: "#3a4b52",
    variable2: "#b56500",
    property: "#1b6ca8",
    operator: "#586e75",
    punctuation: "#586e75",
    deleted: "#c92b27",
    invalid: "#c92b27",
    link: "#1b6ca8",
  },
  terminal: {
    background: "#fdf6e3",
    foreground: "#3a4b52",
    cursor: "#1b6ca8",
    cursorAccent: "#fdf6e3",
    selectionBackground: "#ded7c1",
    black: "#073642",
    red: "#dc322f",
    green: "#6f8a00",
    yellow: "#b58900",
    blue: "#268bd2",
    magenta: "#d33682",
    cyan: "#2aa198",
    white: "#eee8d5",
    brightBlack: "#586e75",
    brightRed: "#cb4b16",
    brightGreen: "#586e75",
    brightYellow: "#657b83",
    brightBlue: "#1b6ca8",
    brightMagenta: "#6c71c4",
    brightCyan: "#1f7d76",
    brightWhite: "#fdf6e3",
  },
};

const catppuccinLatteTheme: ThemeDefinition = {
  id: "catppuccin-latte",
  name: "Catppuccin Latte",
  scheme: "light",
  builtin: true,
  publisher: "Catppuccin",
  description: {
    pt: "Tema claro pastel Catppuccin Latte para toda a interface e editor.",
    en: "Soothing pastel light theme from Catppuccin Latte.",
    es: "Tema claro en tonos pastel de Catppuccin Latte.",
    fr: "Thème clair aux tons pastel de Catppuccin Latte.",
    de: "Helles Theme in sanften Pastellfarben von Catppuccin Latte.",
  },
  preview: ["#eff1f5", "#e6e9ef", "#1e66f5", "#8839ef", "#40a02b"],
  colors: {
    app: "#eff1f5",
    surface: "#ffffff",
    raised: "#e6e9ef",
    overlay: "#ffffff",
    hover: "#dce0e8",
    active: "#ccd0da",
    fg: "#4c4f69",
    muted: "#5c5f77",
    subtle: "#64677e",
    disabled: "#9ca0b0",
    "line-subtle": "#e1e4eb",
    line: "#ccd0da",
    "line-strong": "#9ca0b0",
    accent: "#1a5be0",
    "accent-hover": "#1449b8",
    "on-accent": "#ffffff",
    chrome: "#e8effe",
    "chrome-line": "#7287fd",
    teal: "#179299",
    error: "#d20f39",
    success: "#2d8a22",
    warning: "#d2630c",
    info: "#1e66f5",
    reasoning: "#8839ef",
    scrim: "rgb(48 52 70 / 0.34)",
  },
  syntax: {
    keyword: "#8839ef",
    string: "#2d8a22",
    string2: "#179299",
    number: "#d2630c",
    comment: "#7c7f93",
    type: "#b57614",
    definition: "#1e66f5",
    variable: "#4c4f69",
    variable2: "#d20f39",
    property: "#1e66f5",
    operator: "#04a5e5",
    punctuation: "#5c5f77",
    deleted: "#d20f39",
    invalid: "#d20f39",
    link: "#1e66f5",
  },
  terminal: {
    background: "#eff1f5",
    foreground: "#4c4f69",
    cursor: "#1e66f5",
    cursorAccent: "#eff1f5",
    selectionBackground: "#ccd0da",
    black: "#4c4f69",
    red: "#d20f39",
    green: "#2d8a22",
    yellow: "#b57614",
    blue: "#1e66f5",
    magenta: "#8839ef",
    cyan: "#179299",
    white: "#e6e9ef",
    brightBlack: "#6c6f85",
    brightRed: "#e64553",
    brightGreen: "#40a02b",
    brightYellow: "#df8e1d",
    brightBlue: "#209fb5",
    brightMagenta: "#ea76cb",
    brightCyan: "#04a5e5",
    brightWhite: "#ffffff",
  },
};

const quietLightTheme: ThemeDefinition = {
  id: "quiet-light",
  name: "Quiet Light",
  scheme: "light",
  builtin: true,
  publisher: "CodeBun",
  description: {
    pt: "Tema claro minimalista com acentos suaves de lavanda e sépia.",
    en: "Minimal daylight IDE theme with calm lavender and forest accents.",
    es: "Tema claro minimalista con detalles en lavanda y verde bosque.",
    fr: "Thème clair minimaliste aux accents lavande et vert forêt.",
    de: "Schlichtes, helles IDE-Theme mit Akzenten in Lavendel und Waldgrün.",
  },
  preview: ["#f5f5f5", "#ffffff", "#7a3e9d", "#448c27", "#325cc0"],
  colors: {
    app: "#f5f5f5",
    surface: "#ffffff",
    raised: "#ededf2",
    overlay: "#ffffff",
    hover: "#e4e4ec",
    active: "#d8d8e4",
    fg: "#2e2e32",
    muted: "#575761",
    subtle: "#65656e",
    disabled: "#9e9ea9",
    "line-subtle": "#e7e7ec",
    line: "#d4d4de",
    "line-strong": "#adadb9",
    accent: "#7a3e9d",
    "accent-hover": "#622f80",
    "on-accent": "#ffffff",
    chrome: "#ede2f5",
    "chrome-line": "#b287cf",
    teal: "#325cc0",
    error: "#c62828",
    success: "#357a1e",
    warning: "#9c5d1b",
    info: "#325cc0",
    reasoning: "#7a3e9d",
    scrim: "rgb(30 30 40 / 0.32)",
  },
  syntax: {
    keyword: "#7a3e9d",
    string: "#357a1e",
    string2: "#9c5d1b",
    number: "#9c5d1b",
    comment: "#7a7a85",
    type: "#325cc0",
    definition: "#aa3731",
    variable: "#2e2e32",
    variable2: "#325cc0",
    property: "#325cc0",
    operator: "#575761",
    punctuation: "#575761",
    deleted: "#c62828",
    invalid: "#c62828",
    link: "#325cc0",
  },
  terminal: {
    background: "#ffffff",
    foreground: "#2e2e32",
    cursor: "#7a3e9d",
    cursorAccent: "#ffffff",
    selectionBackground: "#e4dcf0",
    black: "#2e2e32",
    red: "#c62828",
    green: "#357a1e",
    yellow: "#9c5d1b",
    blue: "#325cc0",
    magenta: "#7a3e9d",
    cyan: "#00796b",
    white: "#ededf2",
    brightBlack: "#575761",
    brightRed: "#d32f2f",
    brightGreen: "#448c27",
    brightYellow: "#b26b1d",
    brightBlue: "#3f6ad8",
    brightMagenta: "#8e4db6",
    brightCyan: "#00897b",
    brightWhite: "#ffffff",
  },
};

const oneDarkTheme: ThemeDefinition = {
  id: "one-dark",
  name: "One Dark Pro",
  scheme: "dark",
  builtin: true,
  publisher: "Atom / Binaryify",
  description: {
    pt: "Clássico tema escuro Atom One Dark para interface, código e terminal.",
    en: "Classic Atom One Dark Pro palette across UI, editor and terminal.",
    es: "Paleta clásica de Atom One Dark Pro para la interfaz, el editor y la terminal.",
    fr: "Palette classique d’Atom One Dark Pro pour l’interface, l’éditeur et le terminal.",
    de: "Klassische Farben von Atom One Dark Pro für Oberfläche, Editor und Terminal.",
  },
  preview: ["#21252b", "#282c34", "#61afef", "#c678dd", "#98c379"],
  colors: {
    app: "#21252b",
    surface: "#282c34",
    raised: "#2f343f",
    overlay: "#333844",
    hover: "#383e4b",
    active: "#414858",
    fg: "#e6ebf2",
    muted: "#abb2bf",
    subtle: "#9da2ab",
    disabled: "#5c6370",
    "line-subtle": "#2c313a",
    line: "#3b4048",
    "line-strong": "#525866",
    accent: "#61afef",
    "accent-hover": "#7dc0f7",
    "on-accent": "#16191f",
    chrome: "#273547",
    "chrome-line": "#4d78a6",
    teal: "#56b6c2",
    error: "#e06c75",
    success: "#98c379",
    warning: "#e5c07b",
    info: "#61afef",
    reasoning: "#c678dd",
    scrim: "rgb(14 16 20 / 0.72)",
  },
  syntax: {
    keyword: "#c678dd",
    string: "#98c379",
    string2: "#56b6c2",
    number: "#d19a66",
    comment: "#7f848e",
    type: "#e5c07b",
    definition: "#61afef",
    variable: "#e06c75",
    variable2: "#d19a66",
    property: "#e06c75",
    operator: "#56b6c2",
    punctuation: "#abb2bf",
    deleted: "#e06c75",
    invalid: "#ff6b6b",
    link: "#61afef",
  },
  terminal: {
    background: "#282c34",
    foreground: "#abb2bf",
    cursor: "#61afef",
    cursorAccent: "#282c34",
    selectionBackground: "#3e4451",
    black: "#21252b",
    red: "#e06c75",
    green: "#98c379",
    yellow: "#e5c07b",
    blue: "#61afef",
    magenta: "#c678dd",
    cyan: "#56b6c2",
    white: "#abb2bf",
    brightBlack: "#5c6370",
    brightRed: "#e8828a",
    brightGreen: "#aad18e",
    brightYellow: "#eccd93",
    brightBlue: "#7dc0f7",
    brightMagenta: "#d291e6",
    brightCyan: "#73c9d4",
    brightWhite: "#ffffff",
  },
};

const tokyoNightTheme: ThemeDefinition = {
  id: "tokyo-night",
  name: "Tokyo Night",
  scheme: "dark",
  builtin: true,
  publisher: "Enkia",
  description: {
    pt: "Tema noturno Tokyo Night em tons de índigo e azul elétrico.",
    en: "Tokyo Night dark indigo theme inspired by downtown Tokyo at night.",
    es: "Tema índigo oscuro de Tokyo Night inspirado en el centro de Tokio de noche.",
    fr: "Thème indigo sombre de Tokyo Night inspiré du centre de Tokyo la nuit.",
    de: "Dunkles Tokyo-Night-Theme in Indigo, inspiriert vom nächtlichen Zentrum Tokios.",
  },
  preview: ["#16161e", "#1a1b26", "#7aa2f7", "#bb9af7", "#9ece6a"],
  colors: {
    app: "#16161e",
    surface: "#1a1b26",
    raised: "#222436",
    overlay: "#272a3e",
    hover: "#2f334d",
    active: "#393e5c",
    fg: "#c8d3f5",
    muted: "#9aa5ce",
    subtle: "#8f97bd",
    disabled: "#565f89",
    "line-subtle": "#232638",
    line: "#2f354b",
    "line-strong": "#444b6a",
    accent: "#7aa2f7",
    "accent-hover": "#96b6fa",
    "on-accent": "#15161e",
    chrome: "#252f4f",
    "chrome-line": "#526bb8",
    teal: "#7dcfff",
    error: "#f7768e",
    success: "#9ece6a",
    warning: "#e0af68",
    info: "#7aa2f7",
    reasoning: "#bb9af7",
    scrim: "rgb(10 11 18 / 0.74)",
  },
  syntax: {
    keyword: "#bb9af7",
    string: "#9ece6a",
    string2: "#73daca",
    number: "#ff9e64",
    comment: "#68709a",
    type: "#2ac3de",
    definition: "#7aa2f7",
    variable: "#c0caf5",
    variable2: "#ff9e64",
    property: "#73daca",
    operator: "#89ddff",
    punctuation: "#9aa5ce",
    deleted: "#f7768e",
    invalid: "#ff5370",
    link: "#7aa2f7",
  },
  terminal: {
    background: "#1a1b26",
    foreground: "#c0caf5",
    cursor: "#7aa2f7",
    cursorAccent: "#1a1b26",
    selectionBackground: "#33467c",
    black: "#15161e",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#7dcfff",
    white: "#a9b1d6",
    brightBlack: "#565f89",
    brightRed: "#ff8ca1",
    brightGreen: "#b3dc86",
    brightYellow: "#ebbf7d",
    brightBlue: "#96b6fa",
    brightMagenta: "#cbaef9",
    brightCyan: "#99dcff",
    brightWhite: "#c8d3f5",
  },
};

const catppuccinMochaTheme: ThemeDefinition = {
  id: "catppuccin-mocha",
  name: "Catppuccin Mocha",
  scheme: "dark",
  builtin: true,
  publisher: "Catppuccin",
  description: {
    pt: "Tema escuro Catppuccin Mocha quente e suave.",
    en: "Warm pastel dark theme from Catppuccin Mocha.",
    es: "Tema oscuro en tonos pastel cálidos de Catppuccin Mocha.",
    fr: "Thème sombre aux tons pastel chauds de Catppuccin Mocha.",
    de: "Dunkles Theme in warmen Pastellfarben von Catppuccin Mocha.",
  },
  preview: ["#181825", "#1e1e2e", "#89b4fa", "#cba6f7", "#a6e3a1"],
  colors: {
    app: "#181825",
    surface: "#1e1e2e",
    raised: "#26263a",
    overlay: "#2c2c42",
    hover: "#33334c",
    active: "#3f3f5c",
    fg: "#cdd6f4",
    muted: "#bac2de",
    subtle: "#949ab3",
    disabled: "#6c7086",
    "line-subtle": "#27273b",
    line: "#36364f",
    "line-strong": "#4c4c6d",
    accent: "#89b4fa",
    "accent-hover": "#a6c6fc",
    "on-accent": "#11111b",
    chrome: "#28324c",
    "chrome-line": "#5875b3",
    teal: "#94e2d5",
    error: "#f38ba8",
    success: "#a6e3a1",
    warning: "#f9e2af",
    info: "#89dceb",
    reasoning: "#cba6f7",
    scrim: "rgb(14 14 22 / 0.72)",
  },
  syntax: {
    keyword: "#cba6f7",
    string: "#a6e3a1",
    string2: "#94e2d5",
    number: "#fab387",
    comment: "#7f849c",
    type: "#f9e2af",
    definition: "#89b4fa",
    variable: "#cdd6f4",
    variable2: "#eba0ac",
    property: "#89b4fa",
    operator: "#89dceb",
    punctuation: "#bac2de",
    deleted: "#f38ba8",
    invalid: "#f38ba8",
    link: "#89b4fa",
  },
  terminal: {
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    cursor: "#89b4fa",
    cursorAccent: "#1e1e2e",
    selectionBackground: "#45475a",
    black: "#11111b",
    red: "#f38ba8",
    green: "#a6e3a1",
    yellow: "#f9e2af",
    blue: "#89b4fa",
    magenta: "#cba6f7",
    cyan: "#94e2d5",
    white: "#bac2de",
    brightBlack: "#585b70",
    brightRed: "#f38ba8",
    brightGreen: "#a6e3a1",
    brightYellow: "#f9e2af",
    brightBlue: "#89b4fa",
    brightMagenta: "#f5c2e7",
    brightCyan: "#89dceb",
    brightWhite: "#cdd6f4",
  },
};

const githubDarkTheme: ThemeDefinition = {
  id: "github-dark",
  name: "GitHub Dark",
  scheme: "dark",
  builtin: true,
  publisher: "GitHub",
  description: {
    pt: "Tema escuro inspirado no GitHub Dark Default.",
    en: "Balanced dark IDE theme inspired by GitHub Dark Default.",
    es: "Tema oscuro inspirado en GitHub Dark Default.",
    fr: "Thème sombre inspiré de GitHub Dark Default.",
    de: "Ausgewogenes dunkles IDE-Theme nach dem Vorbild von GitHub Dark Default.",
  },
  preview: ["#0d1117", "#161b22", "#58a6ff", "#e6edf3", "#ff7b72"],
  colors: {
    app: "#0d1117",
    surface: "#161b22",
    raised: "#1f242c",
    overlay: "#262c36",
    hover: "#2c333f",
    active: "#353d4b",
    fg: "#e6edf3",
    muted: "#9ea7b3",
    subtle: "#8c949e",
    disabled: "#545d68",
    "line-subtle": "#21262d",
    line: "#30363d",
    "line-strong": "#484f58",
    accent: "#58a6ff",
    "accent-hover": "#79c0ff",
    "on-accent": "#0d1117",
    chrome: "#182c45",
    "chrome-line": "#388bfd",
    teal: "#56d4dd",
    error: "#ff7b72",
    success: "#56d364",
    warning: "#e3b341",
    info: "#58a6ff",
    reasoning: "#d2a8ff",
    scrim: "rgb(6 8 12 / 0.72)",
  },
  syntax: {
    keyword: "#ff7b72",
    string: "#a5d6ff",
    string2: "#7ee787",
    number: "#79c0ff",
    comment: "#8b949e",
    type: "#ffa657",
    definition: "#d2a8ff",
    variable: "#e6edf3",
    variable2: "#ffa657",
    property: "#79c0ff",
    operator: "#ff7b72",
    punctuation: "#c9d1d9",
    deleted: "#ffa198",
    invalid: "#ff7b72",
    link: "#58a6ff",
  },
  terminal: {
    background: "#161b22",
    foreground: "#e6edf3",
    cursor: "#58a6ff",
    cursorAccent: "#161b22",
    selectionBackground: "#264f78",
    black: "#0d1117",
    red: "#ff7b72",
    green: "#3fb950",
    yellow: "#d29922",
    blue: "#58a6ff",
    magenta: "#bc8cff",
    cyan: "#39c5cf",
    white: "#b1bac4",
    brightBlack: "#6e7681",
    brightRed: "#ffa198",
    brightGreen: "#56d364",
    brightYellow: "#e3b341",
    brightBlue: "#79c0ff",
    brightMagenta: "#d2a8ff",
    brightCyan: "#56d4dd",
    brightWhite: "#f0f6fc",
  },
};

const draculaTheme: ThemeDefinition = {
  id: "dracula",
  name: "Dracula",
  scheme: "dark",
  builtin: false,
  publisher: "CodeBun",
  version: "1.0.0",
  homepage: "https://draculatheme.com",
  description: {
    pt: "Tema escuro Dracula para toda a interface, editor e terminal.",
    en: "Dracula dark theme for the interface, editor and terminal.",
    es: "Tema oscuro Dracula para la interfaz, el editor y la terminal.",
    fr: "Thème sombre Dracula pour l’interface, l’éditeur et le terminal.",
    de: "Dunkles Dracula-Theme für Oberfläche, Editor und Terminal.",
  },
  preview: ["#282a36", "#bd93f9", "#ff79c6", "#50fa7b", "#8be9fd"],
  colors: {
    app: "#282a36",
    surface: "#21222c",
    raised: "#2c2f3e",
    overlay: "#343746",
    hover: "#3b3e52",
    active: "#44475a",
    fg: "#f8f8f2",
    muted: "#c3c9d9",
    subtle: "#95a1c2",
    disabled: "#6272a4",
    "line-subtle": "#313444",
    line: "#44475a",
    "line-strong": "#6272a4",
    accent: "#bd93f9",
    "accent-hover": "#caa9fa",
    "on-accent": "#282a36",
    chrome: "#362f4b",
    "chrome-line": "#655091",
    teal: "#8be9fd",
    error: "#ff5555",
    success: "#50fa7b",
    warning: "#ffb86c",
    info: "#8be9fd",
    reasoning: "#ff79c6",
    scrim: "rgb(18 19 26 / 0.72)",
  },
  syntax: {
    keyword: "#ff79c6",
    string: "#f1fa8c",
    string2: "#ffb86c",
    number: "#bd93f9",
    comment: "#6272a4",
    type: "#8be9fd",
    definition: "#50fa7b",
    variable: "#f8f8f2",
    variable2: "#ffb86c",
    property: "#8be9fd",
    operator: "#ff79c6",
    punctuation: "#f8f8f2",
    deleted: "#ff5555",
    invalid: "#ff5555",
    link: "#8be9fd",
  },
  terminal: {
    background: "#282a36",
    foreground: "#f8f8f2",
    cursor: "#f8f8f2",
    cursorAccent: "#282a36",
    selectionBackground: "#44475a",
    black: "#21222c",
    red: "#ff5555",
    green: "#50fa7b",
    yellow: "#f1fa8c",
    blue: "#bd93f9",
    magenta: "#ff79c6",
    cyan: "#8be9fd",
    white: "#f8f8f2",
    brightBlack: "#6272a4",
    brightRed: "#ff6e6e",
    brightGreen: "#69ff94",
    brightYellow: "#ffffa5",
    brightBlue: "#d6acff",
    brightMagenta: "#ff92df",
    brightCyan: "#a4ffff",
    brightWhite: "#ffffff",
  },
};

export const themes: readonly ThemeDefinition[] = [
  codebunTheme,
  codebunLightTheme,
  githubLightTheme,
  solarizedLightTheme,
  catppuccinLatteTheme,
  quietLightTheme,
  oneDarkTheme,
  tokyoNightTheme,
  catppuccinMochaTheme,
  githubDarkTheme,
  draculaTheme,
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
    (typeof id === "string" ? themesById.get(id) : undefined) ?? codebunTheme
  );
}
