import { z } from "zod";
import { engines, providerEngine, type EngineId, type ModelOption } from "../domain/types";
import type { Preferences } from "../ports/persistence";
import { t } from "../i18n/core";
import { profiles } from "../domain/models/catalog";
import { publicModelFacts } from "./public-model-facts";
import {
  compareVersions,
  isNumericVersion,
  modelFamily,
  modelVersion,
} from "../domain/models/family";
import {
  taskKinds,
  tiers,
  type ModelPrice,
  type ModelProfile,
  type ProfiledModel,
} from "../domain/models/types";

export const profileKey = (family: string) => `model-profile:${family}`;
const rejectedProfileKey = (family: string) => `model-profile-rejected:${family}`;
export const proposalSchema = z.object({
  family: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) =>
        /^[a-z][a-z0-9-]*$/.test(value) && modelFamily(value) === value,
    ),
  engines: z.array(z.enum(engines)).min(1).optional(),
  tier: z.enum(tiers),
  goodAt: z.array(z.enum(taskKinds)).min(1),
  facts: z.object({
    vision: z.boolean().optional(),
    context: z.number().int().positive().optional(),
  }),
  sources: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        url: z.string().url().optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .min(1),
  note: z.string().optional(),
});
const savedSchema = proposalSchema.extend({
  status: z.enum(["verified", "proposed"]),
  checkedVersion: z.string().optional(),
});

function savedProfile(
  store: Pick<Preferences, "preference">,
  family: string,
): ModelProfile | undefined {
  try {
    const parsedProfile = savedSchema.safeParse(
      JSON.parse(store.preference(profileKey(family)) || "null"),
    );
    if (
      parsedProfile.success &&
      parsedProfile.data.family === family &&
      parsedProfile.data.sources.some((source) => source.url)
    )
      return parsedProfile.data;
  } catch {}
}

export const hasProfileDecision = (
  store: Pick<Preferences, "preference">,
  family: string,
) => !!store.preference(profileKey(family)) || !!store.preference(rejectedProfileKey(family));

function withPublicFacts(
  store: Pick<Preferences, "preference">,
  modelId: string,
  profile?: ModelProfile,
): ModelProfile | undefined {
  const published = profile && publicModelFacts(store, modelId);
  if (!published) return profile;
  const { price, context, vision } = published;
  return {
    ...profile,
    facts: {
      ...profile.facts,
      ...(price && { price }),
      ...(context !== undefined && { context }),
      ...(vision !== undefined && { vision }),
    },
  };
}

export function listPrice(
  store: Pick<Preferences, "preference">,
  modelId: string,
): ModelPrice | undefined {
  const family = modelFamily(modelId);
  return (
    publicModelFacts(store, modelId)?.price ??
    profiles.find((profile) => profile.family === family)?.facts.price
  );
}

export function modelProfiles(
  store: Pick<Preferences, "preference">,
  engine: EngineId,
  models: ModelOption[],
  builtins: ModelProfile[] = profiles,
): ProfiledModel[] {
  const latestVersionByFamily = new Map<string, string>();
  for (const model of models) {
    const family = modelFamily(model.id),
      version = modelVersion(model.id);
    if (
      !latestVersionByFamily.has(family) ||
      compareVersions(version, latestVersionByFamily.get(family)!) > 0
    )
      latestVersionByFamily.set(family, version);
  }
  const profilesByFamily = new Map<string, ModelProfile | undefined>();
  return models.map((model) => {
    const family = modelFamily(model.id),
      version = modelVersion(model.id);
    if (!profilesByFamily.has(family)) {
      const profile =
        builtins.find((builtinProfile) => builtinProfile.family === family) ??
        savedProfile(store, family);
      profilesByFamily.set(
        family,
        profile && (!profile.engines || profile.engines.includes(providerEngine(engine)))
          ? profile
          : undefined,
      );
    }
    const profile = withPublicFacts(store, model.id, profilesByFamily.get(family));
    return {
      engine,
      model,
      profile,
      newest: compareVersions(version, latestVersionByFamily.get(family)!) === 0,
      inherited:
        profile?.checkedVersion !== undefined &&
        isNumericVersion(profile.checkedVersion) &&
        isNumericVersion(version) &&
        compareVersions(version, profile.checkedVersion) > 0,
    };
  });
}

function requireWritableProfileFamily(family: string, builtins: ModelProfile[]) {
  if (builtins.some((profile) => profile.family === family))
    throw new Error(t("models.builtin"));
}
export function proposeModelProfile(
  store: Pick<Preferences, "preference" | "setPreference">,
  input: unknown,
  builtins: ModelProfile[] = profiles,
): ModelProfile {
  const parsedProfile = proposalSchema.safeParse(input);
  if (!parsedProfile.success) throw new Error(t("models.invalid"));
  if (!parsedProfile.data.sources.some((source) => source.url))
    throw new Error(t("models.sourceRequired"));
  requireWritableProfileFamily(parsedProfile.data.family, builtins);
  if (savedProfile(store, parsedProfile.data.family)?.status === "verified")
    throw new Error(t("models.approved"));
  const profile: ModelProfile = { ...parsedProfile.data, status: "proposed" };
  store.setPreference(profileKey(profile.family), JSON.stringify(profile));
  return profile;
}
export function approveModelProfile(
  store: Pick<Preferences, "preference" | "setPreference">,
  family: string,
  builtins: ModelProfile[] = profiles,
): void {
  requireWritableProfileFamily(family, builtins);
  const profile = savedProfile(store, family);
  if (!profile) throw new Error(t("models.missing"));
  if (profile.status === "verified") return;
  const approved: ModelProfile = {
    ...profile,
    status: "verified",
    sources: [
      ...profile.sources,
      {
        title: "approved by the user",
        date: new Date().toISOString().slice(0, 10),
      },
    ],
  };
  store.setPreference(profileKey(family), JSON.stringify(approved));
}
export function rejectModelProfile(
  store: Pick<Preferences, "deletePreference" | "setPreference">,
  family: string,
  builtins: ModelProfile[] = profiles,
): void {
  requireWritableProfileFamily(family, builtins);
  store.deletePreference(profileKey(family));
  store.setPreference(rejectedProfileKey(family), "1");
}
