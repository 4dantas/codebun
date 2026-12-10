import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { agentLabel, agentName, normalizeAgentName, sameMessageAuthor } from "../src/domain/agent-identity";
import { setCoreLocale } from "../src/i18n/core";

test("agent names normalize Unicode/spaces, validate input and compact legacy/native names", () => {
  expect(agentName({ id: "native-id", name: "  Lia   Lima  " })).toBe("Lia");
  expect(normalizeAgentName("  Jose\u0301  ")).toBe("José");
  expect(agentName({ id: "native-id", name: "code-reviewer" })).toBe("code-reviewer");
  expect(normalizeAgentName("名".repeat(80))).toBe("名".repeat(80));
  for (const invalidName of [undefined, null, 3, {}, "", "   ", "a".repeat(81), "A\nB", "A\tB", "A\u0000B", "A\u202eB"])
    expect(normalizeAgentName(invalidName)).toBeUndefined();
});

test("legacy fallbacks are human names, deterministic across locales and distinct for these ids", () => {
  const ids = ["a743bd45-3a6b-4000-bffd-e8bd1d9de0c1", "348b7dbe-7332-4b9b-bfa0-0e372129c380"];
  const names = ids.map((id) => agentName({ id }));
  try {
    setCoreLocale("en");
    for (const [index, id] of ids.entries()) {
      expect(agentName({ id })).toBe(names[index]!);
      expect(agentName({ id, name: "  " })).toBe(names[index]!);
      expect(names[index]).toMatch(/^\p{L}+$/u);
      expect(names[index]).not.toContain(id.slice(0, 8));
    }
    expect(new Set(names).size).toBe(ids.length);
  } finally {
    setCoreLocale("pt");
  }
});

test("the shared identity helper builds for the browser without Node dependencies", async () => {
  const bundle = await Bun.build({ entrypoints: [resolve("src/domain/agent-identity.ts")], target: "browser" });
  expect(bundle.success).toBe(true);
  expect(await bundle.outputs[0]!.text()).not.toContain("node:");
});


test("identity labels contain only first name and known model/effort without mutating history", () => {
  const legacy = { id: "old", name: "José da Silva", engine: "codex", model: "model-a", effort: "high" };
  expect(agentLabel(legacy)).toBe("José · model-a · high");
  expect(agentLabel({ ...legacy, model: undefined })).toBe("José · high");
  expect(agentLabel({ id: legacy.id, name: legacy.name })).toBe("José");
  expect(legacy.name).toBe("José da Silva");
  expect(agentName({ id: "accent", name: "Jose\u0301 Silva" })).toBe("José");
});

test("homonyms, destinations and author run settings stay separate when grouping", () => {
  const message = { actorId: "recipient", engine: "claude", sender: { id: "a", name: "Lia Lima", engine: "codex", model: "model-a", effort: "high" } } as const;
  expect(sameMessageAuthor(message, { ...message, sender: { ...message.sender } })).toBe(true);
  for (const sender of [
    { ...message.sender, id: "b", name: "Lia Alves" },
    { ...message.sender, model: "model-b" },
    { ...message.sender, effort: "low" },
    { ...message.sender, engine: "claude" as const },
    undefined,
  ]) expect(sameMessageAuthor(message, { ...message, sender })).toBe(false);
  expect(sameMessageAuthor(message, { ...message, actorId: "another-recipient" })).toBe(false);
});
