import type { AgentUpdate } from "../../domain/updates";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EngineId } from "../../domain/types";
import { t } from "../../i18n/core";
import { agentManifests, agentManifest } from "../engines/manifest";
import { executableProbe } from "../engines/rpc";
import { run } from "../process/process";

export interface UpdateSource {
  engine: EngineId;
  bin: string;
  latest?: () => Promise<string | undefined>;
  found?: RegExp;
}

const versionIn = (text = "") => text.match(/\d+(?:\.\d+)+/)?.[0];

export function isNewerVersion(candidate: string, current: string) {
  const candidateParts = candidate.split(".").map(Number);
  const currentParts = current.split(".").map(Number);
  for (
    let partIndex = 0;
    partIndex < Math.max(candidateParts.length, currentParts.length);
    partIndex++
  )
    if ((candidateParts[partIndex] || 0) !== (currentParts[partIndex] || 0))
      return (candidateParts[partIndex] || 0) > (currentParts[partIndex] || 0);
  return false;
}

export async function npmTag(packageName: string, tag = "latest") {
  const response = await fetch(
    `https://registry.npmjs.org/-/package/${packageName}/dist-tags`,
    { signal: AbortSignal.timeout(10_000) },
  );
  const tags = (await response.json()) as Record<string, string>;
  return tags[tag] || tags.latest;
}

async function claudeChannel() {
  const file = Bun.file(
    join(homedir(), agentManifests.claude.configDirectory, "settings.json"),
  );
  const settings = await file.json().catch(() => ({}));
  return typeof settings.autoUpdatesChannel === "string"
    ? settings.autoUpdatesChannel
    : undefined;
}

const updateChecks: Record<
  EngineId,
  Pick<UpdateSource, "found"> & {
    channel?: () => Promise<string | undefined>;
  }
> = {
  claude: { channel: claudeChannel },
  codex: {},
  antigravity: { found: /Found new version v?(\d+(?:\.\d+)+)/ },
  cursor: {},
  opencode: {},
  "acp:qwen-code": {},
  "acp:kimi-code": {},
};

export const updateSources: UpdateSource[] = (
  Object.keys(updateChecks) as EngineId[]
).map((engine) => {
  const { binary, npmPackage } = agentManifest(engine);
  const check = updateChecks[engine];
  return {
    engine,
    bin: binary,
    ...(npmPackage
      ? {
          latest: async () => npmTag(npmPackage, await check.channel?.()),
        }
      : {}),
    ...(check.found ? { found: check.found } : {}),
  };
});

async function update(source: UpdateSource, say: (text: string) => void) {
  const name = agentManifest(source.engine).name;
  const probe = await executableProbe(source.bin);
  const current = versionIn(probe.version);
  if (!probe.executable || !current) return;
  let target: string | undefined;
  const announce = (version: string) => {
    target = version;
    say(t("updates.updating", { name, version }));
  };
  if (source.latest) {
    const latest = versionIn(await source.latest());
    if (!latest || !isNewerVersion(latest, current)) return;
    announce(latest);
  }
  let output = "";
  const scan = (text: string) => {
    const match = !target && source.found && text.match(source.found);
    if (match) announce(match[1]!);
  };
  const updateArgs = source.engine === "acp:kimi-code" ? ["update", "--yes"] : ["update"];
  const { code } = await run([probe.executable, ...updateArgs], {
    env: { CODEX_NON_INTERACTIVE: "1" },
    timeoutMs: 300_000,
    maxOutput: 0,
    onOutput: (_, text) => {
      output += text;
      scan(output.slice(0, output.lastIndexOf("\n") + 1));
    },
  });
  scan(output);
  const installed = versionIn((await executableProbe(source.bin)).version);
  if (installed && isNewerVersion(installed, current))
    say(t("updates.updated", { name, version: installed }));
  else if (target)
    say(
      t("updates.failed", {
        name,
        reason:
          output.trim().split("\n").pop() ||
          t("updates.exitCode", { code: String(code) }),
      }),
    );
}


export async function availableUpdates(
  sources = updateSources,
): Promise<AgentUpdate[]> {
  const found = await Promise.all(
    sources.map(async (source) => {
      if (!source.latest) return [];
      const current = versionIn((await executableProbe(source.bin)).version);
      const latest =
        current && versionIn(await source.latest().catch(() => undefined));
      return current && latest && isNewerVersion(latest, current)
        ? [{ engine: source.engine, current, latest }]
        : [];
    }),
  );
  return found.flat();
}

export async function updateEngines(
  say: (text: string) => void,
  sources = updateSources,
) {
  await Promise.all(
    sources.map((source) => update(source, say).catch(() => {})),
  );
}
