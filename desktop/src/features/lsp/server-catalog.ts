import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { HostContext, Locale } from "../api/host";
import type { ServerConfig } from "./shared";

interface Installer {
  requires: string;
  command: string[];
}

interface BuiltinServer {
  id: string;
  name: Record<Locale, string>;
  legacyName?: string;
  extensions: string[];
  command: string[];
  alternativeCommands?: string[][];
  enabled: boolean;
  installers: Installer[];
}

const sameInEveryLocale = (name: string): Record<Locale, string> => ({ pt: name, en: name, es: name, fr: name, de: name });

export const builtinServers: BuiltinServer[] = [
  {
    id: "typescript",
    name: { pt: "TypeScript e JavaScript", en: "TypeScript and JavaScript", es: "TypeScript y JavaScript", fr: "TypeScript et JavaScript", de: "TypeScript und JavaScript" },
    legacyName: "TypeScript",
    extensions: ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"],
    command: ["typescript-language-server", "--stdio"],
    enabled: true,
    installers: [
      { requires: "bun", command: ["bun", "add", "-g", "typescript-language-server", "typescript"] },
    ],
  },
  {
    id: "rust",
    name: sameInEveryLocale("Rust"),
    extensions: ["rs"],
    command: ["rust-analyzer"],
    enabled: true,
    installers: [{ requires: "rustup", command: ["rustup", "component", "add", "rust-analyzer"] }],
  },
  {
    id: "python",
    name: sameInEveryLocale("Python"),
    extensions: ["py", "pyi"],
    command: ["basedpyright-langserver", "--stdio"],
    alternativeCommands: [["pyright-langserver", "--stdio"], ["pylsp"]],
    enabled: false,
    installers: [
      { requires: "uv", command: ["uv", "tool", "install", "basedpyright"] },
      { requires: "pipx", command: ["pipx", "install", "basedpyright"] },
      { requires: "python3", command: ["python3", "-m", "pip", "install", "--user", "basedpyright"] },
    ],
  },
  {
    id: "go",
    name: sameInEveryLocale("Go"),
    extensions: ["go"],
    command: ["gopls"],
    enabled: false,
    installers: [{ requires: "go", command: ["go", "install", "golang.org/x/tools/gopls@latest"] }],
  },
];

export const findBuiltin = (serverId: string) =>
  builtinServers.find((builtin) => builtin.id === serverId);

export const builtinConfig = (builtin: BuiltinServer, locale: Locale): ServerConfig => ({
  id: builtin.id,
  name: builtin.name[locale],
  extensions: builtin.extensions,
  command: builtin.command,
  enabled: builtin.enabled,
  builtin: true,
});

export const commandCandidates = (config: ServerConfig): string[][] => {
  const builtin = findBuiltin(config.id);
  const keepsBuiltinCommand =
    builtin && JSON.stringify(builtin.command) === JSON.stringify(config.command);
  return [config.command, ...((keepsBuiltinCommand && builtin.alternativeCommands) || [])];
};

const userBinaryFolders = [".bun/bin", ".cargo/bin", "go/bin", ".local/bin"];

const isExecutableFile = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

type ExecutableLookup = Pick<HostContext, "which" | "didCommandSucceed">;

const isRustupProxy = (path: string) => {
  try {
    return basename(realpathSync(path)) === "rustup";
  } catch {
    return false;
  }
};

const isRunnableExecutable = (path: string, name: string, executables: ExecutableLookup) =>
  name === "rustup" || !isRustupProxy(path) ||
  executables.didCommandSucceed([realpathSync(path), "which", name]);

export const findInstalledExecutable = (name: string, executables: ExecutableLookup) => {
  const onPath = executables.which(name);
  if (name.includes("/")) return onPath;
  const home = process.env.HOME || homedir();
  const candidates = [onPath, ...userBinaryFolders.map((folder) => join(home, folder, name))];
  return candidates.find(
    (path): path is string => !!path && (path === onPath || isExecutableFile(path)) && isRunnableExecutable(path, name, executables),
  );
};

const findServerExecutable = (name: string, root: string, executables: ExecutableLookup) => {
  const projectBinary = join(root, "node_modules/.bin", name);
  if (!name.includes("/") && isExecutableFile(projectBinary)) return projectBinary;
  return findInstalledExecutable(name, executables);
};

export const resolveServerCommand = (config: ServerConfig, root: string, executables: ExecutableLookup) => {
  for (const [name, ...args] of commandCandidates(config)) {
    const executable = name ? findServerExecutable(name, root, executables) : undefined;
    if (executable) return [executable, ...args];
  }
  return undefined;
};

export const availableInstaller = (serverId: string, executables: ExecutableLookup) => {
  for (const { requires, command } of findBuiltin(serverId)?.installers ?? []) {
    const executable = findInstalledExecutable(requires, executables);
    if (executable) return { command, executableCommand: [executable, ...command.slice(1)] };
  }
  return undefined;
};
