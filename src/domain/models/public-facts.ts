import type { ModelPrice } from "./types";
import type { TokenUsage } from "./outcomes";
import {
  compareVersions,
  isNumericVersion,
  modelFamily,
  modelVersion,
} from "./family";

export interface BenchmarkScore {
  name: string;
  version: string;
  score: number;
  source?: string;
}

export interface PublicModelFacts {
  price?: ModelPrice;
  context?: number;
  vision?: boolean;
  benchmark?: BenchmarkScore;
}

export type PublicFactsByModel = Record<string, PublicModelFacts>;

const vendors = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "meta",
  "moonshotai",
  "zai",
  "deepseek",
];
const rankingBenchmark = "Terminal-Bench";
const minimumRankedModels = 8;
const maximumPlausiblePrice = 10_000;
const defaultCacheReadShare = 0.1;

export const publicFactsKey = (modelId: string) =>
  `${modelFamily(modelId)}@${modelVersion(modelId)}`;

const isRecord = (candidate: unknown): candidate is Record<string, unknown> =>
  !!candidate && typeof candidate === "object" && !Array.isArray(candidate);
const recordOf = (candidate: unknown) => (isRecord(candidate) ? candidate : {});
const plausiblePrice = (amount: unknown) =>
  typeof amount === "number" &&
  Number.isFinite(amount) &&
  amount >= 0 &&
  amount <= maximumPlausiblePrice
    ? amount
    : undefined;

function readPrice(cost: unknown): ModelPrice | undefined {
  const listed = recordOf(cost);
  const input = plausiblePrice(listed.input);
  const output = plausiblePrice(listed.output);
  if (!input || !output) return;
  const cacheRead = plausiblePrice(listed.cache_read);
  const cacheWrite = plausiblePrice(listed.cache_write);
  return {
    input,
    output,
    ...(cacheRead !== undefined && { cacheRead }),
    ...(cacheWrite !== undefined && { cacheWrite }),
  };
}

function isBenchmarkVersion(version: unknown): version is string {
  return typeof version === "string" && isNumericVersion(version);
}

function isBenchmarkScore(score: unknown): score is number {
  return typeof score === "number" && score > 0 && score <= 100;
}

function readScores(model: unknown): BenchmarkScore[] {
  const { benchmarks } = recordOf(model);
  if (!Array.isArray(benchmarks)) return [];
  return benchmarks.flatMap((benchmark) => {
    const { name, version, score, source } = recordOf(benchmark);
    if (name !== rankingBenchmark || !isBenchmarkVersion(version) || !isBenchmarkScore(score))
      return [];
    const url =
      typeof source === "string" && source.startsWith("https://")
        ? { source }
        : {};
    return [{ name, version, score, ...url }];
  });
}

function bestScores(models: Record<string, unknown>) {
  const scoresByKey = new Map<string, BenchmarkScore[]>();
  const modelsByVersion = new Map<string, Set<string>>();
  for (const [path, model] of Object.entries(models)) {
    const [vendor = "", modelId = ""] = path.split("/");
    if (!vendors.includes(vendor)) continue;
    const key = `${vendor}/${publicFactsKey(modelId)}`;
    const scores = readScores(model);
    scoresByKey.set(key, [...(scoresByKey.get(key) ?? []), ...scores]);
    for (const { version } of scores)
      modelsByVersion.set(
        version,
        (modelsByVersion.get(version) ?? new Set()).add(key),
      );
  }
  const latest = [...modelsByVersion]
    .filter(([, ranked]) => ranked.size >= minimumRankedModels)
    .map(([version]) => version)
    .sort(compareVersions)
    .at(-1);
  return new Map(
    [...scoresByKey].flatMap(([key, scores]) => {
      const best = scores
        .filter(({ version }) => version === latest)
        .sort((left, right) => right.score - left.score)[0];
      return best ? [[key, best] as const] : [];
    }),
  );
}

function readFacts(model: unknown): PublicModelFacts {
  const { cost, limit, modalities } = recordOf(model);
  const { context } = recordOf(limit);
  const { input: inputs } = recordOf(modalities);
  return {
    price: readPrice(cost),
    context:
      Number.isSafeInteger(context) && Number(context) > 0
        ? Number(context)
        : undefined,
    vision: Array.isArray(inputs) ? inputs.includes("image") : undefined,
  };
}

function agreedFact<Field extends "price" | "context" | "vision">(
  variants: PublicModelFacts[],
  field: Field,
): Pick<PublicModelFacts, Field> | undefined {
  const known = variants.filter((facts) => facts[field] !== undefined);
  const distinct = new Set(known.map((facts) => JSON.stringify(facts[field])));
  return distinct.size === 1 ? { [field]: known[0]![field] } as Pick<PublicModelFacts, Field> : undefined;
}

export function compactPublicFacts(
  providers: unknown,
  models: unknown,
): PublicFactsByModel {
  const benchmarks = bestScores(recordOf(models));
  const variantsByKey = new Map<string, PublicModelFacts[]>();
  for (const vendor of vendors) {
    const listed = recordOf(recordOf(recordOf(providers)[vendor]).models);
    for (const [modelId, model] of Object.entries(listed)) {
      const key = publicFactsKey(modelId);
      const benchmark = benchmarks.get(`${vendor}/${key}`);
      const variant = { ...readFacts(model), ...(benchmark && { benchmark }) };
      variantsByKey.set(key, [...(variantsByKey.get(key) ?? []), variant]);
    }
  }
  const facts: PublicFactsByModel = {};
  for (const [key, variants] of variantsByKey) {
    const benchmark = variants.find((variant) => variant.benchmark)?.benchmark;
    const agreed = {
      ...agreedFact(variants, "price"),
      ...agreedFact(variants, "context"),
      ...agreedFact(variants, "vision"),
      ...(benchmark && { benchmark }),
    };
    if (agreed.price || benchmark) facts[key] = agreed;
  }
  return facts;
}

export function usageCost(usage: TokenUsage, price: ModelPrice): number {
  const { cacheReadTokens, cacheCreationTokens } = usage;
  const uncachedTokens = Math.max(
    0,
    usage.inputTokens - cacheReadTokens - cacheCreationTokens,
  );
  const cacheRead = price.cacheRead ?? price.input * defaultCacheReadShare;
  const cacheWrite = price.cacheWrite ?? price.input;
  return (
    (uncachedTokens * price.input +
      cacheReadTokens * cacheRead +
      cacheCreationTokens * cacheWrite +
      usage.outputTokens * price.output) /
    1_000_000
  );
}
