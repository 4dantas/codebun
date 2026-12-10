import { readFileSync, writeFileSync } from "node:fs";
import { agentManifests, connectionManifests } from "../../src/adapters/engines/manifest";
import type { EngineId } from "../../src/domain/types";
import { slashCommandCatalog } from "../../src/presentation/commands/slash-commands";
import { hostFeatures } from "../src/features/registry.host";

const recordingPath = process.argv[2];
if (!recordingPath) throw new Error("usage: bun scripts/refresh-recording.ts <ready.json>");

const recording = JSON.parse(readFileSync(recordingPath, "utf8"));
const agentIds = Object.values(agentManifests).map((manifest) => manifest.id);

recording.slashCommands = slashCommandCatalog(agentIds);
recording.snapshot.featureManifests = hostFeatures
  .map((feature) => feature.manifest)
  .filter((manifest) => !manifest.isHiddenFromCatalog);
recording.snapshot.plugins = (recording.snapshot.plugins ?? []).map((plugin: { id: EngineId }) => ({
  ...plugin,
  ...connectionManifests[plugin.id],
}));

writeFileSync(recordingPath, JSON.stringify(recording));
