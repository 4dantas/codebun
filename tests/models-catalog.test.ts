import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { profiles } from "../src/domain/models/catalog";
import { modelFamily } from "../src/domain/models/family";
import { modelProfiles } from "../src/application/model-profiles";
import { engines, type ModelOption } from "../src/domain/types";

const catalogExportPath = process.env.CODEBUN_MODEL_CATALOGS || "/tmp/cb-ext/catalogs.json";
test.skipIf(!existsSync(catalogExportPath))(
  `all ${profiles.length} built-in profiles match an exported native catalogue model`,
  () => {
    const exportedModelsByEngine = JSON.parse(readFileSync(catalogExportPath, "utf8")) as Record<
      string,
      { id: string; name: string }[]
    >;
    const matchedFamilies = new Set<string>();
    for (const engine of engines) {
      const models: ModelOption[] = (exportedModelsByEngine[engine] || []).map((model) => ({
        ...model,
        efforts: [],
      }));
      for (const profiledModel of modelProfiles(
        { preference: () => undefined },
        engine,
        models,
      )) {
        if (!profiledModel.profile) continue;
        expect(profiledModel.profile.family).toBe(modelFamily(profiledModel.model.id));
        matchedFamilies.add(profiledModel.profile.family);
        if (
          profiledModel.profile.checkedVersion === "120b" ||
          !profiledModel.profile.checkedVersion
        )
          expect(profiledModel.inherited).toBe(false);
      }
    }
    expect(profiles.length).toBeGreaterThan(0);
    expect(
      profiles
        .filter((profile) => !matchedFamilies.has(profile.family))
        .map((profile) => profile.family),
    ).toEqual([]);
  },
);
