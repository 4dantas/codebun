import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { locales } from "../../src/i18n";
import { de } from "../src/remote-page/i18n/dictionary.de";
import { es } from "../src/remote-page/i18n/dictionary.es";
import { fr } from "../src/remote-page/i18n/dictionary.fr";
import { en } from "../src/remote-page/i18n/dictionary.en";
import { pt } from "../src/remote-page/i18n/dictionary.pt";

const pageRoot = join(import.meta.dir, "../src/remote-page");
const keysBuiltByTemplate: Record<string, string[]> = {
  "`remote.${id}`": ["sessions", "agent", "orchestrator", "usage"].map((view) => `remote.${view}`),
  "`chat.goal.${goal.status}`": ["active", "paused", "complete", "blocked"].map((status) => `chat.goal.${status}`),
  "`orchestrator.state.${": [
    "idle",
    "queued",
    "starting",
    "running",
    "waiting",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "unknown",
  ].map((state) => `orchestrator.state.${state}`),
  "`orchestrator.native.state.${agent.state}`": ["running", "completed", "failed", "cancelled"].map(
    (state) => `orchestrator.native.state.${state}`,
  ),
};

const listLiveSourceFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "i18n" ? [] : listLiveSourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });

const liveSource = listLiveSourceFiles(pageRoot)
  .map((file) => readFileSync(file, "utf8"))
  .join("\n");

const isBuiltByTemplate = (key: string) =>
  Object.entries(keysBuiltByTemplate).some(
    ([template, keys]) => liveSource.includes(template) && keys.includes(key),
  );

test("every phone page dictionary key is used by the live page", () => {
  const unusedKeys = Object.keys(pt).filter(
    (key) => !liveSource.includes(`"${key}"`) && !isBuiltByTemplate(key),
  );
  expect(unusedKeys).toEqual([]);
});

test("every key the live page asks for is in the dictionary", () => {
  const keysAskedByName = [...liveSource.matchAll(/\bt\(\s*"([^"]+)"/g)].map((match) => match[1]!);
  const keysAskedByTemplate = Object.values(keysBuiltByTemplate).flat();
  const missingKeys = [...keysAskedByName, ...keysAskedByTemplate].filter((key) => !(key in pt));
  expect(keysAskedByName.length).toBeGreaterThan(0);
  expect(missingKeys).toEqual([]);
});

test("every supported language has exactly the same remote keys", () => {
  const dictionaries = { pt, en, es, fr, de };
  const keys = Object.keys(pt).sort();
  for (const locale of locales)
    expect(Object.keys(dictionaries[locale]).sort(), locale).toEqual(keys);
});
