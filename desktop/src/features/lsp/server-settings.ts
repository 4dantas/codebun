import { newServerConfig, normalizeServerPatch } from "./server-configs";
import type { LspSession } from "./session";
import type { Requests, ServerConfig } from "./shared";

type ConfigureInput = Requests["configure"]["input"];

function withChange(current: ServerConfig[], { id, remove, ...patch }: ConfigureInput) {
  if (remove)
    return current.filter((config) => config.id !== id || config.builtin);
  const changes = normalizeServerPatch(patch);
  if (current.some((config) => config.id === id))
    return current.map((config) =>
      config.id === id ? { ...config, ...changes } : config,
    );
  return [
    ...current,
    { ...newServerConfig(String(id)), enabled: true, ...changes },
  ];
}

const requiresRestart = ({ remove, enabled, command }: ConfigureInput) =>
  Boolean(remove || enabled === false || command);

export function configureServer({ configs, pool }: LspSession, input: ConfigureInput) {
  const next = withChange(configs.read(), input);
  configs.save(next);
  const running = pool.get(input.id);
  if (running && requiresRestart(input)) pool.stop(running);
  pool.forgetError(input.id);
  return next.map((config) => pool.stateOf(config));
}

export const listServers = ({ configs, pool }: LspSession) =>
  configs.read().map((config) => pool.stateOf(config));

export async function installServer(session: LspSession, serverId: string) {
  const config = session.configs.read().find((candidate) => candidate.id === serverId);
  if (config) await session.pool.install(config);
  return listServers(session);
}
