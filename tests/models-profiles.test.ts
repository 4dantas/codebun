import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { t } from "../src/i18n/core";
import {
  approveModelProfile,
  modelProfiles,
  profileKey,
  proposeModelProfile,
  rejectModelProfile,
} from "../src/application/model-profiles";
import type { ModelProfile } from "../src/domain/models/types";

const storeDirectories: string[] = [];
afterEach(() => {
  for (const storeDirectory of storeDirectories.splice(0))
    rmSync(storeDirectory, { recursive: true, force: true });
});
function openTemporaryStore() {
  const storeDirectory = mkdtempSync(join(tmpdir(), "model-profiles-"));
  storeDirectories.push(storeDirectory);
  return new Store(join(storeDirectory, "db"));
}

const profile: ModelProfile = {
  family: "test-model",
  tier: "balanced",
  goodAt: ["implement", "quick"],
  facts: { vision: true },
  checkedVersion: "4.5",
  status: "verified",
  sources: [
    {
      title: "Fixture benchmark",
      url: "https://example.com/bench",
      date: "2026-11-12",
    },
  ],
};
const models = [
  "test-4.5-model",
  "test-4.6-model-low",
  "test-4.6-model-high",
].map((id) => ({ id, name: id, efforts: [] }));

test("built-in profiles cover all versions, newest variants and inherited claims", () => {
  const store = openTemporaryStore();
  try {
    const profiledModels = modelProfiles(store, "cursor", models, [profile]);
    expect(profiledModels.map((modelWithProfile) => modelWithProfile.newest)).toEqual([false, true, true]);
    expect(profiledModels.map((modelWithProfile) => modelWithProfile.inherited)).toEqual([false, true, true]);
    expect(profiledModels.every((modelWithProfile) => modelWithProfile.profile === profile)).toBe(true);
    expect(
      modelProfiles(store, "cursor", models, [
        { ...profile, checkedVersion: undefined },
      ]).every((modelWithProfile) => !modelWithProfile.inherited),
    ).toBe(true);
    expect(
      modelProfiles(store, "cursor", models, [
        { ...profile, checkedVersion: "4.10" },
      ]).every((modelWithProfile) => !modelWithProfile.inherited),
    ).toBe(true);
    expect(
      modelProfiles(store, "cursor", models, [
        { ...profile, engines: ["codex"] },
      ]).every((modelWithProfile) => !modelWithProfile.profile),
    ).toBe(true);
    expect(
      modelProfiles(
        store,
        "cursor",
        [{ id: "unknown", name: "Unknown", efforts: [] }],
        [profile],
      )[0],
    ).toMatchObject({ newest: true, inherited: false });
  } finally {
    store.close();
  }
});

test("proposals require URL evidence, approval persists and rejection deletes", () => {
  const store = openTemporaryStore();
  try {
    expect(() =>
      proposeModelProfile(store, { ...profile, sources: [] }, []),
    ).toThrow();
    expect(() =>
      proposeModelProfile(
        store,
        { ...profile, sources: [{ title: "Memory", date: "2026-11-12" }] },
        [],
      ),
    ).toThrow();
    expect(() =>
      proposeModelProfile(
        store,
        {
          ...profile,
          sources: [{ title: "Bad", date: "2026-11-12", url: "not-url" }],
        },
        [],
      ),
    ).toThrow();
    const proposed = proposeModelProfile(
      store,
      { ...profile, engines: ["cursor"] },
      [],
    );
    expect(proposed.status).toBe("proposed");
    expect(modelProfiles(store, "cursor", models, [])[0]!.profile?.status).toBe(
      "proposed",
    );
    expect(
      modelProfiles(store, "codex", models, [])[0]!.profile,
    ).toBeUndefined();
    approveModelProfile(store, profile.family, []);
    const approved = modelProfiles(store, "cursor", models, [])[0]!.profile!;
    expect(approved.status).toBe("verified");
    const storedProfile = store.preference(profileKey(profile.family));
    expect(() => proposeModelProfile(store, { ...profile, tier: "fast" }, []))
      .toThrow(t("models.approved"));
    expect(store.preference(profileKey(profile.family))).toBe(storedProfile);
    expect(approved.sources.at(-1)).toEqual({
      title: "approved by the user",
      date: new Date().toISOString().slice(0, 10),
    });
    approveModelProfile(store, profile.family, []);
    expect(
      modelProfiles(store, "cursor", models, [])[0]!.profile!.sources,
    ).toHaveLength(2);
    rejectModelProfile(store, profile.family, []);
    expect(store.preference(profileKey(profile.family))).toBeUndefined();
    expect(
      modelProfiles(store, "cursor", models, [])[0]!.profile,
    ).toBeUndefined();
    expect(() => approveModelProfile(store, "missing", [])).toThrow();
    expect(proposeModelProfile(store, profile, []).status).toBe("proposed");
  } finally {
    store.close();
  }
});

test("preferences cannot replace or delete a built-in profile; malformed data is ignored", () => {
  const store = openTemporaryStore();
  try {
    proposeModelProfile(store, { ...profile, tier: "strong" }, []);
    expect(modelProfiles(store, "cursor", models, [profile])[0]!.profile).toBe(
      profile,
    );
    expect(() =>
      rejectModelProfile(store, profile.family, [profile]),
    ).toThrow();
    expect(() =>
      approveModelProfile(store, profile.family, [profile]),
    ).toThrow();
    expect(() => proposeModelProfile(store, profile, [profile])).toThrow();
    expect(store.preference(profileKey(profile.family))).toBeDefined();
    for (const storedProfile of [
      "broken",
      "null",
      '{"tier":"strong"}',
      JSON.stringify({ ...profile, family: "other" }),
      JSON.stringify({ ...profile, sources: [] }),
    ]) {
      store.setPreference(profileKey(profile.family), storedProfile);
      expect(
        modelProfiles(store, "cursor", models, [])[0]!.profile,
      ).toBeUndefined();
    }
    expect(
      modelProfiles(
        store,
        "claude",
        [
          { id: "claude-haiku-4-5-20251001", name: "Haiku", efforts: [] },
          { id: "claude-haiku-4-5-20251002", name: "Haiku", efforts: [] },
        ],
        [{ ...profile, family: "claude-haiku", checkedVersion: "4.5" }],
      ).map(({ newest, inherited }) => ({ newest, inherited })),
    ).toEqual([
      { newest: true, inherited: false },
      { newest: true, inherited: false },
    ]);
  } finally {
    store.close();
  }
});

test("unknown checked versions and unversioned ids never inherit numeric claims", () => {
  const store = openTemporaryStore();
  try {
    for (const checkedVersion of ["120b", "unknown", undefined]) {
      const builtinProfile = { ...profile, checkedVersion };
      expect(
        modelProfiles(store, "cursor", models, [builtinProfile]).every(
          (modelWithProfile) => modelWithProfile.inherited === false,
        ),
      ).toBe(true);
      store.setPreference(profileKey(profile.family), JSON.stringify(builtinProfile));
      const storedProfile = modelProfiles(store, "cursor", models, []);
      expect(storedProfile[0]!.profile?.checkedVersion).toBe(checkedVersion);
      expect(storedProfile.every((modelWithProfile) => modelWithProfile.inherited === false)).toBe(true);
    }
    const aliases = [
      { id: "gpt-reserve", name: "Reserve", efforts: [] },
      { id: "gpt-oss-120b-medium", name: "OSS", efforts: [] },
    ];
    for (const model of aliases) {
      const family = model.id === "gpt-reserve" ? "gpt-reserve" : "gpt-oss";
      expect(
        modelProfiles(
          store,
          "codex",
          [model],
          [{ ...profile, family, checkedVersion: "0" }],
        )[0]!.inherited,
      ).toBe(false);
    }
  } finally {
    store.close();
  }
});
