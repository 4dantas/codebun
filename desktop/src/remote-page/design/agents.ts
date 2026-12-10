import { useSyncExternalStore } from "react";
import type { AgentDisplay as DeclaredAgentDisplay } from "../../../../src/domain/agent-display";

interface AgentConnection {
  id: string;
  name?: string;
  display?: DeclaredAgentDisplay;
}

export interface AgentDisplay {
  name: string;
  lightColor?: string;
  darkColor?: string;
  iconFile?: string;
  preservesIconColors: boolean;
}

const HIGHEST_RGB_COLOR = 0xff_ff_ff;
const listeners = new Set<() => void>();
let displayByAgent = new Map<string, AgentDisplay>();
let iconUrlByFile = new Map<string, string>();
let catalogueVersion = 0;

function announceChange() {
  catalogueVersion++;
  for (const listener of listeners) listener();
}

const cssColor = (color: unknown) =>
  typeof color === "number" && Number.isInteger(color) && color >= 0 && color <= HIGHEST_RGB_COLOR
    ? `#${color.toString(16).padStart(6, "0")}`
    : undefined;

const isIconFileName = (file: unknown): file is string =>
  typeof file === "string" && file.endsWith(".svg") && !/[\\/]/.test(file);

function readAgentDisplay(connection: AgentConnection): AgentDisplay {
  const display = connection.display;
  return {
    name: connection.name || connection.id,
    lightColor: cssColor(display?.brandColor?.light),
    darkColor: cssColor(display?.brandColor?.dark),
    iconFile: isIconFileName(display?.icon) ? display.icon : undefined,
    preservesIconColors: display?.preservesIconColors === true,
  };
}

export function readAgents(connections: readonly AgentConnection[] | undefined) {
  const next = new Map<string, AgentDisplay>();
  for (const connection of connections ?? [])
    if (connection.id) next.set(connection.id, readAgentDisplay(connection));
  if (JSON.stringify([...next]) === JSON.stringify([...displayByAgent])) return;
  displayByAgent = next;
  announceChange();
}

export function registerAgentIcons(urlByPath: Record<string, string>) {
  iconUrlByFile = new Map(
    Object.entries(urlByPath).map(([path, url]) => [path.slice(path.lastIndexOf("/") + 1), url]),
  );
  announceChange();
}

export const agentName = (agent: string) => displayByAgent.get(agent)?.name ?? agent;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const readCatalogueVersion = () => catalogueVersion;

export function useAgentDisplay(agent: string) {
  useSyncExternalStore(subscribe, readCatalogueVersion, readCatalogueVersion);
  const display = displayByAgent.get(agent);
  return { display, iconUrl: display?.iconFile ? iconUrlByFile.get(display.iconFile) : undefined };
}
