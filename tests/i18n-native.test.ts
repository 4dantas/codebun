import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { locales, localeNames } from "../src/i18n";

const nativeSource = join(import.meta.dirname, "../desktop/native/src");
const readSource = (path: string) => readFileSync(join(nativeSource, path), "utf8");
const protectedTokens = (message: string) =>
  message.match(/\{\w+\}|(?:Ctrl|Alt)\+[^\s)]+/g)?.sort() ?? [];

const literal = String.raw`"(?:[^"\\\n]|\\.)*"`;
const labelPattern = (source: string) => new RegExp(source.replaceAll(/\bS\b/g, literal).replaceAll(", ", String.raw`,\s*`), "g");
const pickedLabel = labelPattern(String.raw`\bpick\([^,]+, S, (S)`);
const translatedPair = labelPattern(String.raw`=> \(S, (S)\)`);
const tableLabels: Record<string, RegExp> = {
  "screens/git/translations.rs": translatedPair,
  "screens/files/operations.rs": translatedPair,
  "shell/views.rs": labelPattern(String.raw`\bitem\(S, S, S, (S),`),
  "shell/title_bar.rs": labelPattern(String.raw`\(S, (S), S, S, (?:chat|ui\.)`),
  "conversation/chat/port.rs": labelPattern(String.raw`Some\(\(S, (S)\)\)`),
  "screens/settings/storage.rs": labelPattern(String.raw`\(S, S, (S), S, (S)\)|=> \(S, (S)\)`),
  "screens/settings/mod.rs": labelPattern(String.raw`\(S, S, (S), S\)`),
  "screens/insights.rs": labelPattern(String.raw`\(S, S, (S)\)`),
  "screens/palette.rs": labelPattern(String.raw`\(S, S, (S)\)`),
  "screens/orchestrator/model.rs": labelPattern(String.raw`\(Tone::\w+, S, (S)\)`),
  "conversation/chat/blocks/trail.rs": labelPattern(String.raw`\(\s*\(S, S\), \((S), (S)\),?\s*\)`),
};
const translatingHelper = /(?:\blet (\w+) = (?:move )?\|\s*(?:\w+(?:: &str)?,\s*)?(?:portuguese|pt_text)\b|\bfn (\w+)\([^)]*\bportuguese: &'static str)/g;

function englishLabels(path: string, source: string) {
  const patterns = [pickedLabel];
  if (path.startsWith("screens/dashboard/")) patterns.push(labelPattern(String.raw`\btranslate\(\s*S, (S)`));
  if (tableLabels[path]) patterns.push(tableLabels[path]);
  for (const [, closure, method] of source.matchAll(translatingHelper))
    patterns.push(labelPattern(String.raw`\b${closure ?? method}\(\s*(?:[\w&.]+, )?S, (S),?\s*\)`));
  return patterns.flatMap((pattern) =>
    [...source.matchAll(pattern)].flatMap((match) => match.slice(1).filter(Boolean).map((english) => JSON.parse(english) as string)),
  );
}

test("the native language pickers and host agree on codes and names", () => {
  const registry = readSource("design/i18n.rs");
  for (const locale of locales)
    expect(registry).toContain(`("${locale}", "${localeNames[locale]}")`);
});

test("native translations cover literal labels and preserve variables and shortcuts", () => {
  const translated = new Set<string>();
  const translations = locales.filter((locale) => locale !== "pt" && locale !== "en");
  const labels = translations.map(() => "(" + literal + ")").join(", ");
  const entry = new RegExp(String.raw`^\s*(${literal}) => \(${labels}\),$`, "gm");
  for (const area of ["execution", "workspace", "screens", "editor", "secrets"]) {
    const catalog = readSource(`design/i18n/${area}.rs`);
    const entries = [...catalog.matchAll(entry)];
    expect(entries.length, area).toBe(catalog.match(/^\s*".*" => /gm)?.length ?? 0);
    for (const match of entries) {
      const english = JSON.parse(match[1]!) as string;
      expect(translated.has(english), english).toBe(false);
      translated.add(english);
      for (const literal of match.slice(2)) {
        const label = JSON.parse(literal) as string;
        expect(label.trim(), english).not.toBe("");
        expect(label, english).not.toMatch(/<unk>|▁/);
        expect(protectedTokens(label), english).toEqual(protectedTokens(english));
      }
    }
  }
  const missing = new Set<string>();
  for (const path of new Bun.Glob("**/*.rs").scanSync({ cwd: nativeSource })) {
    if (path.endsWith("tests.rs")) continue;
    const source = readSource(path).replace(/#\[cfg\(test\)\]\s*mod \w+\s*\{[\s\S]*?^\}/gm, "");
    for (const english of englishLabels(path, source))
      if (/[a-z]/i.test(english.replace(/\{\w+\}/g, "")) && !translated.has(english))
        missing.add(`${path} · ${english}`);
  }
  expect([...missing]).toEqual([]);
});
