import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../../src/adapters/storage/store";
import { modelsKey } from "../../src/application/models";
import { proposeModelProfile, profileKey } from "../../src/application/model-profiles";
import { profiles } from "../../src/domain/models/catalog";
import { modelProfileHandlers } from "../src/host/sessions/models";

test("model handlers use the current store's cached catalog and approve/reject profiles", async () => {
  const path = await mkdtemp(join(tmpdir(), "desktop-models-"));
  const first = new Store(join(path, "first")),
    second = new Store(join(path, "second"));
  let current = first;
  const handlers = modelProfileHandlers(() => current);
  try {
    expect(handlers.modelProfiles({ engine: "cursor" })).toEqual([]);
    first.setPreference(modelsKey("cursor"), "bad JSON");
    expect(handlers.modelProfiles({ engine: "cursor" })).toEqual([]);
    first.setPreference(
      modelsKey("cursor"),
      JSON.stringify([
        null,
        { id: 4 },
        { id: "fixture-6-thinker", name: "Thinker", efforts: [] },
      ]),
    );
    proposeModelProfile(first, {
      family: "fixture-thinker",
      tier: "strong",
      goodAt: ["debug"],
      facts: {},
      sources: [
        {
          title: "Fixture",
          url: "https://example.com/model",
          date: "2026-11-12",
        },
      ],
    });
    expect(handlers.modelProfiles({ engine: "cursor" })).toHaveLength(1);
    expect(
      handlers.modelProfiles({ engine: "cursor" })[0]?.profile?.status,
    ).toBe("proposed");
    handlers.modelProfileApprove({ family: "fixture-thinker" });
    expect(
      handlers.modelProfiles({ engine: "cursor" })[0]?.profile?.status,
    ).toBe("verified");
    expect(
      JSON.parse(first.preference(profileKey("fixture-thinker"))!).sources.at(
        -1,
      ).title,
    ).toBe("approved by the user");
    current = second;
    expect(handlers.modelProfiles({ engine: "cursor" })).toEqual([]);
    handlers.modelProfileReject({ family: "fixture-thinker" });
    expect(first.preference(profileKey("fixture-thinker"))).toBeDefined();
    current = first;
    handlers.modelProfileReject({ family: "fixture-thinker" });
    expect(first.preference(profileKey("fixture-thinker"))).toBeUndefined();
    for (const profile of profiles)
      expect(() =>
        handlers.modelProfileReject({ family: profile.family }),
      ).toThrow();
  } finally {
    first.close();
    second.close();
    await rm(path, { recursive: true, force: true });
  }
});
