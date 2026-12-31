import type { HostContext } from "../api/host";
import { builtinConfig, builtinServers, findBuiltin } from "./server-catalog";
import type { Notices, ServerConfig } from "./shared";

const normalizeExtensions = (extensions: unknown[]) => [
  ...new Set(
    extensions
      .map((extension) => String(extension).replace(/^\./, "").toLowerCase())
      .filter(Boolean),
  ),
];

export const normalizeServerPatch = (
  patch: Partial<ServerConfig>,
): Partial<ServerConfig> => ({
  ...(typeof patch.name === "string" && patch.name.trim()
    ? { name: patch.name.trim() }
    : {}),
  ...(Array.isArray(patch.extensions)
    ? { extensions: normalizeExtensions(patch.extensions) }
    : {}),
  ...(Array.isArray(patch.command) && patch.command.length
    ? { command: patch.command.map(String) }
    : {}),
  ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
});

export const newServerConfig = (id: string): ServerConfig => ({
  id,
  name: id,
  extensions: [],
  command: [],
  enabled: false,
});

function readSavedConfigs(context: HostContext<Notices>): Partial<ServerConfig>[] {
  try {
    const parsed = JSON.parse(context.preference("servers") ?? "[]");
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  return [];
}

function savedBuiltinPatch(saved: Partial<ServerConfig>[], serverId: string) {
  const patch = normalizeServerPatch(saved.find((config) => config.id === serverId) ?? {});
  if (patch.name === findBuiltin(serverId)?.legacyName) delete patch.name;
  return patch;
}

function readServerConfigs(context: HostContext<Notices>): ServerConfig[] {
  const saved = readSavedConfigs(context);
  const builtins = builtinServers.map((builtin) => ({
    ...builtinConfig(builtin, context.locale()),
    ...savedBuiltinPatch(saved, builtin.id),
  }));
  const custom = saved
    .filter((config) => typeof config.id === "string" && !findBuiltin(config.id))
    .map((config) => ({
      ...newServerConfig(config.id!),
      ...normalizeServerPatch(config),
      id: config.id!,
    }));
  return [...builtins, ...custom];
}

function toSavedForm(context: HostContext<Notices>, { builtin: _, ...config }: ServerConfig): Partial<ServerConfig> {
  const builtin = findBuiltin(config.id);
  if (!builtin) return config;
  const defaults = builtinConfig(builtin, context.locale());
  const changedFields = (["name", "extensions", "command", "enabled"] as const).filter(
    (field) => JSON.stringify(config[field]) !== JSON.stringify(defaults[field]),
  );
  return {
    id: config.id,
    ...Object.fromEntries(changedFields.map((field) => [field, config[field]])),
  };
}

export function createServerConfigStore(context: HostContext<Notices>) {
  return {
    read: () => readServerConfigs(context),
    save: (configs: ServerConfig[]) =>
      context.setPreference("servers", JSON.stringify(configs.map((config) => toSavedForm(context, config)))),
  };
}
