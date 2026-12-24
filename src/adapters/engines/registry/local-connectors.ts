import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { nativeAcpEngines, registryEnginePrefix, type NativeAcpEngineId } from "../../../domain/types";
import type { RegistryAgent } from "../../../domain/agent-registry";
import { agentManifests, nativeAcpArguments } from "../manifest";

const connectors = nativeAcpEngines.map(engine => {
  const manifest = agentManifests[engine];
  return {
    engine,
    id: engine.slice(registryEnginePrefix.length),
    name: manifest.name,
    author: manifest.vendor,
    repository: manifest.homepage,
    packageName: manifest.npmPackage,
    command: manifest.binary,
    args: nativeAcpArguments[engine],
  };
});

export interface ConnectorCandidate extends RegistryAgent {
  local?: { command: string; args: string[]; env: Record<string, string> };
}

function readPackageVersion(command: string, connector: (typeof connectors)[number]): string | null | undefined {
  let entry: string;
  try {
    entry = realpathSync(command);
  } catch {
    return;
  }
  const parent = dirname(entry);
  for (const directory of [parent, dirname(parent)]) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      const executable = manifest.bin?.[connector.command];
      if (typeof executable !== "string" || resolve(directory, executable) !== entry) continue;
      if (manifest.name !== connector.packageName) return null;
      if (typeof manifest.version === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(manifest.version))
        return manifest.version;
    } catch {}
  }
}

export function connectorVersion(engine: NativeAcpEngineId, command: string) {
  const connector = connectors.find((entry) => engine === entry.engine);
  return connector && readPackageVersion(command, connector);
}

export function localConnectors(searchPath = process.env.PATH): ConnectorCandidate[] {
  return connectors.flatMap((connector) => {
    const command = Bun.which(connector.command, { PATH: searchPath });
    if (!command) return [];
    const version = readPackageVersion(command, connector);
    if (!version) return [];
    return [{
      id: connector.id,
      name: connector.name,
      version,
      authors: [connector.author],
      description: [connector.command, ...connector.args].join(" "),
      repository: connector.repository,
      distribution: {},
      local: { command, args: connector.args, env: {} },
    }];
  });
}
