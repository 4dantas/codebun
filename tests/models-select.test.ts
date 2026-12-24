import { expect, test } from "bun:test";
import { selectRoute, type RouteCandidate } from "../src/domain/models/select";
import { modelFamily } from "../src/domain/models/family";
import { modelProfiles } from "../src/application/model-profiles";
import { profiles } from "../src/domain/models/catalog";
import { agentManifest } from "../src/adapters/engines/manifest";
import type { EngineId } from "../src/domain/types";
import {
  statsKey,
  type ModelProfile,
  type RouteRequest,
  type TaskKind,
  type Tier,
} from "../src/domain/models/types";

function candidate(
  engine: EngineId,
  id = "test-6-model",
  tier: Tier = "balanced",
  tasks: TaskKind[] = ["implement"],
): RouteCandidate {
  const profile: ModelProfile = {
    family: modelFamily(id),
    tier,
    goodAt: tasks,
    facts: {},
    sources: [],
    status: "verified",
  };
  return {
    engine,
    capabilities: { edits: true },
    models: [
      { engine, model: { id, name: id, efforts: [] }, profile, newest: true },
    ],
  };
}

test("task eligibility excludes unknown, proposed, old and wrong-engine models", () => {
  const baseCandidate = candidate("codex");
  expect(selectRoute({ task: "implement" }, [])).toBeUndefined();
  for (const modelOverrides of [
    { profile: undefined },
    { newest: false },
    { engine: "claude" as const },
    { profile: { ...baseCandidate.models[0]!.profile!, status: "proposed" as const } },
    { profile: { ...baseCandidate.models[0]!.profile!, engines: ["claude" as const] } },
  ]) {
    expect(
      selectRoute({ task: "implement" }, [
        { ...baseCandidate, models: [{ ...baseCandidate.models[0]!, ...modelOverrides }] },
      ]),
    ).toBeUndefined();
  }
  expect(selectRoute({ task: "debug" }, [baseCandidate])).toBeUndefined();
  const inherited = {
    ...baseCandidate,
    models: [{ ...baseCandidate.models[0]!, inherited: true }],
  };
  expect(selectRoute({ task: "implement" }, [inherited])?.reason).toContain(
    "inherited profile",
  );
});

test("image needs engine generation tools, independently of profile tasks", () => {
  const baseCandidate = candidate("claude", "test-6-model", "balanced", ["implement"]);
  expect(selectRoute({ task: "image" }, [baseCandidate])).toBeUndefined();
  expect(
    selectRoute({ task: "image" }, [
      { ...baseCandidate, capabilities: { edits: true, imageGeneration: true } },
    ])?.engine,
  ).toBe("claude");
});

test.each([
  ["quick", "fast"],
  ["debug", "strong"],
  ["architecture", "strong"],
  ["docs", "balanced"],
  ["implement", "balanced"],
] as const)("%s defaults to %s before quota or preference", (task, tier) => {
  const candidates = (["fast", "balanced", "strong"] as const).map(
    (candidateTier, i) => ({
      ...candidate("codex", `family-${candidateTier}-1`, candidateTier, [task]),
      preferred: candidateTier !== tier,
      capacity: candidateTier === tier ? "high use" : "ok",
    }),
  );
  expect(selectRoute({ task }, candidates)?.model).toBe(
    candidates.find((routeCandidate) => routeCandidate.models[0]!.profile!.tier === tier)!
      .models[0]!.model.id,
  );
  expect(selectRoute({ task, tier: "fast" }, candidates)?.model).toBe(
    candidates[0]!.models[0]!.model.id,
  );
});

test("tier distance, capacity, preference and stable order resolve ties in that order", () => {
  const codex = candidate("codex"),
    claude = candidate("claude"),
    cursor = candidate("cursor");
  for (const [first, second] of [
    ["ok", "high use"],
    ["high use", undefined],
    [undefined, "exhausted"],
  ]) {
    expect(
      selectRoute({ task: "implement" }, [
        { ...codex, capacity: second, preferred: true },
        { ...claude, capacity: first },
      ])?.engine,
    ).toBe("claude");
  }
  expect(
    selectRoute({ task: "implement" }, [codex, { ...claude, preferred: true }])
      ?.engine,
  ).toBe("claude");
  expect(
    selectRoute({ task: "implement" }, [cursor, codex, claude])?.engine,
  ).toBe("cursor");
  expect(
    selectRoute({ task: "implement", tier: "strong" }, [
      candidate("codex", "first-1", "fast"),
      candidate("claude", "second-1", "balanced"),
    ])?.engine,
  ).toBe("claude");
});

test("equal tier distance favors the higher tier before price", () => {
  const fast = candidate("codex", "gpt-6-luna", "fast");
  const strong = candidate("claude", "claude-opus-5-5", "strong");
  fast.models[0]!.profile!.facts.price = { input: 1, output: 2 };
  strong.models[0]!.profile!.facts.price = { input: 5, output: 10 };
  expect(selectRoute({ task: "implement" }, [fast, strong])?.engine).toBe(
    "claude",
  );
});

test("avoid yields to a supported alternative, and permits the only option", () => {
  const codex = { ...candidate("codex"), capacity: "ok", preferred: true };
  const claude = candidate("claude", "test-6-model", "strong");
  expect(
    selectRoute({ task: "implement", avoid: ["codex"] }, [codex, claude])
      ?.engine,
  ).toBe("claude");
  expect(
    selectRoute({ task: "implement", avoid: ["codex"] }, [codex])?.reason,
  ).toContain("no alternative");
});

test("avoidFamilies excludes the author's model across engines and permits a fallback", () => {
  const author = candidate("claude", "claude-sonnet-5-5", "balanced", ["review"]);
  const sameFamily = candidate(
    "antigravity",
    "claude-sonnet-5-5-thinking",
    "balanced",
    ["review"],
  );
  const differentFamily = candidate("codex", "gpt-6.1-sol", "strong", ["review"]);
  const request: RouteRequest = {
    task: "review",
    avoid: ["claude"],
    avoidFamilies: ["claude-sonnet"],
  };
  expect(selectRoute(request, [author, sameFamily, differentFamily])?.engine).toBe(
    "codex",
  );
  const fallback = selectRoute(request, [author, sameFamily]);
  expect(fallback?.engine).toBe("antigravity");
  expect(fallback?.reason).toContain("no alternative to avoided model family");
});

test("the cap also keeps strong models out while a cheaper one can do the task", () => {
  const fast = candidate("codex", "fast-model-1", "fast", ["docs"]);
  const strong = candidate("claude", "strong-model-1", "strong", ["docs"]);
  expect(selectRoute({ task: "docs" }, [strong, fast])?.engine).toBe("codex");
  expect(selectRoute({ task: "docs" }, [strong])?.engine).toBe("claude");
});

test("quick and docs cap an explicit strong request at balanced", () => {
  for (const task of ["quick", "docs"] as const) {
    const balanced = candidate("codex", "balanced-model-1", "balanced", [task]);
    const strong = candidate("claude", "strong-model-1", "strong", [task]);
    const choices = [strong, balanced];
    const route = selectRoute({ task, tier: "strong" }, choices);
    expect(route).toMatchObject({ engine: "codex", capped: "strong" });
    expect(route?.reason).toContain(`tier strong capped to balanced for ${task}`);
    expect(
      selectRoute({ task, tier: "balanced" }, choices)?.capped,
    ).toBeUndefined();
  }
});

test("Cursor effort variants choose medium or high independent of catalogue order", () => {
  const baseCandidate = candidate("cursor", "grok-4.7-high", "strong", [
    "quick",
    "debug",
  ]);
  baseCandidate.models = [
    "grok-4.7-xhigh-fast",
    "grok-4.7-low",
    "grok-4.7-medium",
    "grok-4.7-high-fast",
    "grok-4.7-high",
  ].map((id) => ({ ...baseCandidate.models[0]!, model: { id, name: id, efforts: [] } }));
  for (const models of [baseCandidate.models, baseCandidate.models.toReversed()]) {
    expect(selectRoute({ task: "quick" }, [{ ...baseCandidate, models }])?.model).toBe(
      "grok-4.7-medium",
    );
    expect(selectRoute({ task: "debug" }, [{ ...baseCandidate, models }])?.model).toBe(
      "grok-4.7-high",
    );
    expect(
      selectRoute({ task: "debug" }, [
        {
          ...baseCandidate,
          models: [
            ...models,
            {
              ...models[0]!,
              model: { id: "grok-4.7", name: "Grok", efforts: [] },
            },
          ],
        },
      ])?.model,
    ).toBe("grok-4.7");
  }
});

test.each(["exhausted", "needs login"])(
  "%s is excluded before tier, preference, avoid or version",
  (capacity) => {
    const blocked = {
      ...candidate("codex", "gpt-6.1-sol", "strong"),
      capacity,
      preferred: true,
    };
    const alternative = {
      ...candidate("cursor", "gpt-5.6-sol-high", "balanced"),
      capacity: "high use",
    };
    expect(
      selectRoute({ task: "implement", tier: "strong" }, [blocked, alternative])
        ?.engine,
    ).toBe("cursor");
    expect(
      selectRoute({ task: "implement", avoid: ["cursor"] }, [
        blocked,
        alternative,
      ])?.engine,
    ).toBe("cursor");
    const onlyRoute = selectRoute({ task: "implement" }, [blocked]);
    expect(onlyRoute?.engine).toBe("codex");
    expect(onlyRoute?.reason).toContain(capacity);
    expect(onlyRoute?.reason).toContain("no available alternative");
  },
);

test("newest family version across engines wins before quota and preference; ties use both", () => {
  const newest = {
    ...candidate("codex", "gpt-6.1-sol", "strong"),
    capacity: "high use",
  };
  const older = {
    ...candidate("cursor", "gpt-5.6-sol-high", "strong"),
    capacity: "ok",
    preferred: true,
  };
  for (const choices of [
    [older, newest],
    [newest, older],
  ])
    expect(selectRoute({ task: "implement" }, choices)?.engine).toBe("codex");
  const tied = {
    ...candidate("cursor", "gpt-6.1-sol-high", "strong"),
    capacity: "ok",
    preferred: true,
  };
  expect(selectRoute({ task: "implement" }, [newest, tied])?.engine).toBe(
    "cursor",
  );
  expect(
    selectRoute({ task: "implement" }, [{ ...newest, capacity: "ok" }, tied])
      ?.engine,
  ).toBe("cursor");
  const olderModel = older.models[0]!;
  olderModel.profile = { ...olderModel.profile!, checkedVersion: "6.1" };
  const reason = selectRoute({ task: "implement" }, [older])?.reason;
  expect(reason).toContain("previous version");
  expect(reason).not.toContain("newest version");
});

function realCandidate(engine: EngineId, modelIds: string[]): RouteCandidate {
  return {
    engine,
    capabilities: agentManifest(engine).capabilities,
    models: modelProfiles(
      { preference: () => undefined },
      engine,
      modelIds.map((id) => ({ id, name: id, efforts: [] })),
    ),
  };
}

test("architecture uses strong debug/research/review profiles from the real catalogue", () => {
  expect(
    profiles.some((profile) => profile.goodAt.includes("architecture")),
  ).toBe(false);
  const codex = realCandidate("codex", [
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6.1-sol",
  ]);
  const claude = realCandidate("claude", [
    "claude-sonnet-5-5",
    "claude-opus-5-5",
  ]);
  const route = selectRoute({ task: "architecture" }, [codex, claude]);
  expect(route).toMatchObject({ engine: "codex", model: "gpt-6.1-sol" });
  expect(route?.reason).toContain("architecture fallback");
  expect(route?.reason).toContain("debug, research or review");
  expect(
    selectRoute({ task: "architecture" }, [
      realCandidate("codex", ["gpt-6.1-terra"]),
    ]),
  ).toBeUndefined();
  const direct = candidate("cursor", "direct-1", "balanced", ["architecture"]);
  expect(selectRoute({ task: "architecture" }, [codex, direct])?.engine).toBe(
    "cursor",
  );
});

test("image routes by engine capability and strongest newest verified real profile", () => {
  expect(profiles.some((profile) => profile.goodAt.includes("image"))).toBe(
    false,
  );
  const codex = realCandidate("codex", [
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
  ]);
  const claude = {
    ...realCandidate("claude", ["claude-opus-5-5"]),
    preferred: true,
  };
  expect(codex.capabilities.imageGeneration).toBe(true);
  expect(claude.capabilities.imageGeneration).not.toBe(true);
  const route = selectRoute({ task: "image", tier: "fast" }, [claude, codex]);
  expect(route).toMatchObject({ engine: "codex", model: "gpt-6.1-sol" });
  expect(route?.reason).toContain("engine image generation capability");
  const unprofiled = realCandidate("codex", ["unknown-1", "default-1"]);
  unprofiled.models[1]!.model.isDefault = true;
  expect(selectRoute({ task: "image" }, [unprofiled])).toMatchObject({
    engine: "codex",
    model: "default-1",
  });
  expect(
    selectRoute({ task: "image" }, [{ ...unprofiled, models: [] }]),
  ).toMatchObject({ engine: "codex", model: undefined });
});

test("within a tier the cheaper model wins before quota and preference; unknown price goes last", () => {
  const candidateWithPrice = (engine: EngineId, id: string, input?: number) => {
    const baseCandidate = candidate(engine, id, "strong", ["review"]);
    const routeCandidate = baseCandidate.models[0]!;
    routeCandidate.profile = { ...routeCandidate.profile!, facts: input === undefined ? {} : { price: { input, output: input * 5 } } };
    return baseCandidate;
  };
  const astra = { ...candidateWithPrice("codex", "gpt-6-astra", 10), capacity: "ok", preferred: true };
  const opus = { ...candidateWithPrice("claude", "claude-opus-5-5", 4), capacity: "high use" };
  const unknown = { ...candidateWithPrice("cursor", "mystery-1"), capacity: "ok", preferred: true };
  const route = selectRoute({ task: "review", tier: "strong" }, [astra, unknown, opus]);
  expect(route?.engine).toBe("claude");
  expect(selectRoute({ task: "review", tier: "strong" }, [unknown, astra])?.engine).toBe("codex");
  const haiku = candidateWithPrice("antigravity", "claude-haiku-5-5", 0.1);
  haiku.models[0]!.profile!.tier = "fast";
  expect(selectRoute({ task: "review", tier: "strong" }, [haiku, astra])?.engine).toBe("codex");
});

test("effort follows the chosen tier unless an explicit offered effort wins", () => {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const baseCandidate = candidate("codex", "test-6-model", "balanced", ["quick", "implement", "debug"]);
  baseCandidate.models[0]!.model.efforts = efforts;
  expect(selectRoute({ task: "quick" }, [baseCandidate])?.effort).toBe("medium");
  expect(selectRoute({ task: "implement" }, [baseCandidate])?.effort).toBe("medium");
  const strong = selectRoute({ task: "debug" }, [baseCandidate]);
  expect(strong?.effort).toBe("medium");
  expect(strong?.reason).toContain("effort medium");
  expect(selectRoute({ task: "implement", effort: "xhigh" }, [baseCandidate])?.effort).toBe("xhigh");
  expect(selectRoute({ task: "implement", effort: "ultra" }, [baseCandidate])?.effort).toBe("medium");
  baseCandidate.models[0]!.model.efforts = ["low", "high"];
  expect(selectRoute({ task: "quick" }, [baseCandidate])?.effort).toBeUndefined();
  expect(selectRoute({ task: "implement" }, [candidate("cursor")])?.effort).toBeUndefined();
});

test("the route reports the chosen profile tier and omits it without a profile", () => {
  const route = selectRoute({ task: "implement", tier: "strong" }, [
    candidate("codex"),
  ]);
  expect(route?.tier).toBe("balanced");
  const unprofiled = realCandidate("codex", ["unknown-1"]);
  expect(selectRoute({ task: "image" }, [unprofiled])).not.toHaveProperty(
    "tier",
  );
});

test("learning prefers the model whose deliveries are accepted more, once there is enough evidence", () => {
  const cheaper = candidate("codex");
  const better = candidate("claude");
  cheaper.models[0]!.profile!.facts.price = { input: 1, output: 2 };
  better.models[0]!.profile!.facts.price = { input: 5, output: 10 };
  const cheaperKey = statsKey(cheaper.engine, cheaper.models[0]!.model.id);
  const betterKey = statsKey(better.engine, better.models[0]!.model.id);
  const stats = {
    [cheaperKey]: { success: 5, failure: 3 },
    [betterKey]: { success: 6, failure: 2 },
  };
  const request = { task: "implement", stats } as const;
  const choices = [better, cheaper];
  const baseline = selectRoute(request, choices)!;
  expect(baseline.engine).toBe("codex");
  expect(selectRoute({ ...request, learning: "off" }, choices)).toEqual(
    baseline,
  );

  const learned = selectRoute({ ...request, learning: "on" }, choices)!;
  expect(learned.engine).toBe("claude");
  expect(learned.reason).toContain("accepted 70% of 8");
  expect(selectRoute({ ...request, learning: "shadow" }, choices)).toEqual({
    ...baseline,
    shadow: {
      engine: learned.engine,
      model: learned.model,
      reason: learned.reason,
    },
  });

  for (const outcomes of [
    { [betterKey]: stats[betterKey]! },
    { ...stats, [betterKey]: { success: 4, failure: 0 } },
    { ...stats, [betterKey]: { success: 5, failure: 2 } },
  ]) {
    for (const learning of ["on", "shadow"] as const) {
      expect(
        selectRoute({ ...request, learning, stats: outcomes }, choices),
      ).toMatchObject({ engine: baseline.engine, model: baseline.model });
    }
  }
  const favorsBaseline = { ...stats, [cheaperKey]: { success: 5, failure: 0 } };
  expect(
    selectRoute({ ...request, learning: "on", stats: favorsBaseline }, choices)
      ?.reason,
  ).toContain("accepted 86% of 5");
  expect(
    selectRoute({ ...request, learning: "shadow", stats: favorsBaseline }, choices),
  ).toEqual(baseline);

  better.models[0]!.profile!.tier = "fast";
  expect(selectRoute({ ...request, learning: "on" }, choices)).toMatchObject({
    engine: baseline.engine,
    tier: baseline.tier,
  });
});

function pricedStats(accepted: number, rejected: number, costPerAttempt: number) {
  const priced = accepted + rejected;
  return { success: accepted, failure: rejected, costUsd: costPerAttempt * priced, priced };
}

test("learning crosses to a stronger tier only when each accepted delivery is worth it", () => {
  const balanced = candidate("claude", "alpha-6-model");
  const strong = candidate("codex", "beta-6-model", "strong");
  const pick = (strongCost: number) =>
    selectRoute(
      {
        task: "implement",
        learning: "on",
        stats: {
          "claude:alpha-6-model": pricedStats(10, 10, 1),
          "codex:beta-6-model": pricedStats(16, 4, strongCost),
        },
      },
      [balanced, strong],
    );
  expect(pick(1.5)).toMatchObject({ engine: "codex", tier: "strong" });
  expect(pick(1.5)?.reason).toContain("per accepted delivery");
  expect(pick(6)).toMatchObject({ engine: "claude", tier: "balanced" });
});

test("a new version inherits part of the previous evidence and gives way when it regresses", () => {
  const versions = realCandidate("claude", ["claude-sonnet-5-5", "claude-sonnet-5-6"]);
  const route = (stats: Record<string, { success: number; failure: number }>) =>
    selectRoute({ task: "implement", learning: "on", stats }, [versions]);
  const previous = { "claude:claude-sonnet-5-5": { success: 30, failure: 10 } };
  expect(route(previous)).toMatchObject({ model: "claude-sonnet-5-6" });
  expect(route(previous)?.reason).toContain("of 10");
  expect(
    route({ ...previous, "claude:claude-sonnet-5-6": { success: 3, failure: 12 } }),
  ).toMatchObject({ model: "claude-sonnet-5-5" });
  expect(
    route({ ...previous, "claude:claude-sonnet-5-6": { success: 1, failure: 4 } }),
  ).toMatchObject({ model: "claude-sonnet-5-6" });
});

test("the learned choice does not depend on candidate order nor drift past the tolerated loss", () => {
  const stats = {
    "codex:alpha-6-model": pricedStats(49, 49, 1),
    "claude:beta-6-model": pricedStats(44, 54, 0.675),
    "antigravity:gamma-6-model": pricedStats(39, 59, 0.488),
  };
  const first = candidate("codex", "alpha-6-model");
  first.preferred = true;
  const others = [
    candidate("claude", "beta-6-model"),
    candidate("antigravity", "gamma-6-model"),
  ];
  for (const choices of [others, [...others].reverse()])
    expect(
      selectRoute({ task: "implement", learning: "on", stats }, [first, ...choices]),
    ).toMatchObject({ model: "beta-6-model" });
});

test("a regression returns to the version it was measured against, at the exact limit, and observe mode reports it", () => {
  const versions = realCandidate("claude", [
    "claude-sonnet-5-4",
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
  ]);
  const stats = {
    "claude:claude-sonnet-5-4": { success: 13, failure: 5 },
    "claude:claude-sonnet-5-6": { success: 9, failure: 9 },
  };
  const request = { task: "implement", stats } as const;
  expect(selectRoute({ ...request, learning: "on" }, [versions])?.model).toBe(
    "claude-sonnet-5-4",
  );
  expect(selectRoute({ ...request, learning: "shadow" }, [versions])).toMatchObject({
    model: "claude-sonnet-5-6",
    shadow: { model: "claude-sonnet-5-4" },
  });
});

test("a regression counts every variant of the version, in any catalogue order", () => {
  const ids = ["claude-sonnet-5-5", "claude-sonnet-5-6", "claude-sonnet-5-6-20261201"];
  const stats = {
    "claude:claude-sonnet-5-5": { success: 12, failure: 0 },
    "claude:claude-sonnet-5-6": { success: 1, failure: 11 },
  };
  for (const catalogue of [ids, [...ids].reverse()])
    expect(
      selectRoute({ task: "implement", learning: "on", stats }, [
        realCandidate("claude", catalogue),
      ])?.model,
    ).toBe("claude-sonnet-5-5");
});
