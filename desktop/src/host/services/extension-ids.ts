import { isEngine } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { solarExtensionId } from "../../contracts/extensions";
import { isBuiltinTheme, type ThemeId } from "../../contracts/themes";
import type { ManagedToolTable } from "../ports/managed-tools";

export interface ExtensionCatalog {
  features(): string[];
  themes(): ThemeId[];
  managedTools(): ManagedToolTable;
}

export function parseExtensionId(catalog: ExtensionCatalog, id: string) {
  if (id === solarExtensionId) return { kind: "icons" } as const;
  const extension = typeof id === "string" ? findExtension(catalog, id) : undefined;
  if (extension) return extension;
  throw new Error(t("extensions.unknown", { id }));
}

function findExtension(catalog: ExtensionCatalog, id: string) {
  const separatorIndex = id.indexOf(":");
  const kind = id.slice(0, separatorIndex);
  const name = id.slice(separatorIndex + 1);
  if (kind === "agent" && isEngine(name)) return { kind, name } as const;
  if (kind === "tool") return findToolExtension(catalog, name);
  if (kind === "feature" && catalog.features().includes(name))
    return { kind, name } as const;
  if (kind === "theme") return findThemeExtension(catalog, name);
}

function findToolExtension(catalog: ExtensionCatalog, name: string) {
  const tools = catalog.managedTools();
  const entry = Object.hasOwn(tools, name) ? tools[name] : undefined;
  if (entry) return { kind: "tool", entry } as const;
}

function findThemeExtension(catalog: ExtensionCatalog, name: string) {
  if (isBuiltinTheme(name)) return;
  const theme = catalog.themes().find((candidate) => candidate === name);
  if (theme) return { kind: "theme", name: theme } as const;
}
