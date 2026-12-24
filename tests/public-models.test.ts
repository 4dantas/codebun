import { expect, test } from "bun:test";
import {
  proposeDiscoveredModels,
  refreshPublicModels,
} from "../src/application/public-models";
import {
  listPrice,
  modelProfiles,
  rejectModelProfile,
} from "../src/application/model-profiles";
import { publicModelFacts } from "../src/application/public-model-facts";
import { compactPublicFacts, usageCost } from "../src/domain/models/public-facts";

const HOUR_MS = 60 * 60_000;
const isOpen = () => true;
const START = Date.UTC(2026, 11, 21);

function memoryStore() {
  const saved = new Map<string, string>();
  return {
    preference: (key: string) => saved.get(key),
    setPreference: (key: string, value: string) => void saved.set(key, value),
    deletePreference: (key: string) => void saved.delete(key),
  };
}

function publicCatalogue(opusPrice = 4) {
  const filler = Array.from({ length: 24 }, (_, index) => `filler${index}x-1.0`);
  const listed = [...filler, "novel-1.0"];
  const benchmark = (score: number, version = "2.1") => ({
    benchmarks: [
      { name: "Terminal-Bench", version, score, source: "https://example.com/tb" },
      { name: "Other", version: "9", score: 99 },
    ],
  });
  return {
    providers: {
      anthropic: {
        models: {
          "claude-opus-5-6": {
            cost: { input: opusPrice, output: 20, cache_read: 0.4, cache_write: 5 },
            limit: { context: 1_000_000 },
            modalities: { input: ["text", "image"] },
            release_date: "2026-12-21",
          },
          "claude-broken-1-0": { cost: { input: "free", output: -1 }, limit: null },
        },
      },
      openai: {
        models: Object.fromEntries(
          listed.map((id) => [id, { cost: { input: 1, output: 2 } }]),
        ),
      },
      reseller: { models: { "claude-opus-5-6": { cost: { input: 99, output: 99 } } } },
    },
    models: {
      ...Object.fromEntries(
        filler.slice(0, 10).map((id, index) => [`openai/${id}`, benchmark(60 + index)]),
      ),
      "openai/novel-1.0": benchmark(66),
      "openai/filler11x-1.0": benchmark(95, "3.0"),
    },
  };
}

test("public facts come from the vendor, refresh once a day and ignore malformed or short answers", async () => {
  const store = memoryStore();
  let downloads = 0;
  const source = (price?: number) => async () => {
    downloads++;
    return publicCatalogue(price);
  };
  expect(await refreshPublicModels(store, source(), isOpen, START)).toBe(true);
  expect(await refreshPublicModels(store, source(8), isOpen, START + HOUR_MS)).toBe(false);
  expect(downloads).toBe(1);
  expect(publicModelFacts(store, "claude-opus-5-6")).toEqual({
    price: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
    context: 1_000_000,
    vision: true,
  });
  expect(publicModelFacts(store, "claude-broken-1-0")?.price).toBeUndefined();
  expect(publicModelFacts(store, "filler11x-1.0")?.benchmark).toBeUndefined();
  expect(await refreshPublicModels(store, source(8), isOpen, START + 25 * HOUR_MS)).toBe(true);
  expect(listPrice(store, "claude-opus-5-6")?.input).toBe(8);
  const priceless = async () => ({
    providers: {
      openai: {
        models: Object.fromEntries(
          Array.from({ length: 30 }, (_, index) => [`blank${index}x-1.0`, null]),
        ),
      },
    },
    models: {},
  });
  expect(await refreshPublicModels(store, priceless, isOpen, START + 60 * HOUR_MS)).toBe(false);
  const empty = async () => ({ providers: {}, models: "maintenance" });
  expect(await refreshPublicModels(store, empty, isOpen, START + 60 * HOUR_MS)).toBe(false);
  expect(listPrice(store, "claude-opus-5-6")?.input).toBe(8);
});

test("a model without a profile becomes a proposal that routes only after approval, and a rejection is final", async () => {
  const store = memoryStore();
  const offered = [{ id: "novel-1.0", name: "Novel", efforts: [] }];
  expect(proposeDiscoveredModels(store, "cursor", offered)).toEqual([]);
  await refreshPublicModels(store, async () => publicCatalogue(), isOpen, START);
  expect(proposeDiscoveredModels(store, "cursor", offered)).toEqual(["novel"]);
  expect(proposeDiscoveredModels(store, "cursor", offered)).toEqual([]);
  expect(modelProfiles(store, "cursor", offered)[0]?.profile?.status).not.toBe("verified");
  rejectModelProfile(store, "novel");
  expect(proposeDiscoveredModels(store, "cursor", offered)).toEqual([]);
});

test("cached tokens are charged at their own price", () => {
  const usage = {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadTokens: 800_000,
    cacheCreationTokens: 100_000,
  };
  const price = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
  expect(usageCost(usage, price)).toBeCloseTo(0.4 + 0.32 + 0.5 + 2);
});

test("sizes with different prices share no price, and a score stays with its vendor", () => {
  const cost = (input: number) => ({ cost: { input, output: input * 2 } });
  const ranked = Object.fromEntries(
    Array.from({ length: 8 }, (_, index) => [
      `openai/filler${index}x-1.0`,
      { benchmarks: [{ name: "Terminal-Bench", version: "2.1", score: 50 }] },
    ]),
  );
  const facts = compactPublicFacts(
    {
      meta: { models: { "llama-3.1-8b": cost(1), "llama-3.1-70b": cost(9) } },
      openai: { models: { "novel-1": cost(3) } },
    },
    {
      ...ranked,
      "anthropic/novel-1": {
        benchmarks: [{ name: "Terminal-Bench", version: "2.1", score: 80 }],
      },
    },
  );
  expect(facts["llama@3.1"]?.price).toBeUndefined();
  expect(facts["novel@1"]).toEqual({ price: { input: 3, output: 6 } });
});
