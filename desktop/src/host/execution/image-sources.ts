import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import recipe from "../../../executor/Containerfile" with { type: "text" };
import accounts from "../../../executor/accounts.mjs" with { type: "text" };
import agent from "../../../executor/agent.mjs" with { type: "text" };
import commands from "../../../executor/commands.mjs" with { type: "text" };
import desktop from "../../../executor/desktop.mjs" with { type: "text" };
import engines from "../../../executor/engines.mjs" with { type: "text" };
import gateway from "../../../executor/gateway.mjs" with { type: "text" };
import project from "../../../executor/project.mjs" with { type: "text" };

export const imageSources = {
  Containerfile: recipe,
  "accounts.mjs": accounts,
  "agent.mjs": agent,
  "commands.mjs": commands,
  "desktop.mjs": desktop,
  "engines.mjs": engines,
  "gateway.mjs": gateway,
  "project.mjs": project,
} as const;

export async function writeImageSources(directory: string) {
  await Promise.all(
    Object.entries(imageSources).map(([name, source]) =>
      writeFile(join(directory, name), source),
    ),
  );
}
