import { t } from "../i18n/core";
import { isEngine, type EngineId } from "../domain/types";

export { patchStats } from "./patch-stats";
export { extractTestReport, type ComparisonParticipant, type ComparisonGroup, groupComparisons } from "./comparison-groups";

export interface BestOfNChoice {
  engine: EngineId;
  model?: string;
  effort?: string;
}

export interface ParsedBestOfN {
  choices: BestOfNChoice[];
  prompt: string;
}

export function normalizeGroup(group?: string): string | undefined {
  if (group === undefined) return undefined;
  const trimmed = group.trim();
  if (!trimmed || trimmed.length > 120 || /[\0-\x1f\x7f]/.test(trimmed))
    throw new Error(t("core.groupInvalid"));
  return trimmed;
}

export function parseBestOfN(command: string): ParsedBestOfN {
  const commandBody = command.trim().replace(/^\/best-of-n(?=\s|$)\s*/i, "");
  const firstWhitespace = /\s/.exec(commandBody);
  if (!firstWhitespace) throw new Error(t("cmd.bestOfNUsage"));
  const choicesText = commandBody.slice(0, firstWhitespace.index).trim();
  const prompt = commandBody.slice(firstWhitespace.index).trim();
  if (!choicesText || !prompt) throw new Error(t("cmd.bestOfNUsage"));
  const choiceSpecs = choicesText.split(",");
  if (choiceSpecs.length < 2) throw new Error(t("cmd.bestOfNUsage"));
  return { choices: choiceSpecs.map(parseChoice), prompt };
}

function parseChoice(specification: string): BestOfNChoice {
  const trimmed = specification.trim();
  if (!trimmed) throw new Error(t("cmd.bestOfNUsage"));
  const colon = trimmed.indexOf(":");
  const engine = (colon < 0 ? trimmed : trimmed.slice(0, colon)).trim();
  const model = colon < 0 ? undefined : trimmed.slice(colon + 1).trim();
  if (!isEngine(engine)) throw new Error(t("cmd.chooseEngine"));
  if (colon >= 0 && !model) throw new Error(t("cmd.bestOfNUsage"));
  return model ? { engine, model } : { engine };
}
