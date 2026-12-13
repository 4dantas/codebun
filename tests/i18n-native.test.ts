import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { locales, localeNames } from "../src/i18n";

const nativeSource = join(import.meta.dirname, "../desktop/native/src");
const readSource = (path: string) => readFileSync(join(nativeSource, path), "utf8");
const protectedTokens = (message: string) =>
  message.match(/\{\w+\}|(?:Ctrl|Alt)\+[^\s)]+/g)?.sort() ?? [];

test("the native language pickers and host agree on codes and names", () => {
  const registry = readSource("design/i18n.rs");
  for (const locale of locales)
    expect(registry).toContain(`("${locale}", "${localeNames[locale]}")`);
});

test("native translations cover literal labels and preserve variables and shortcuts", () => {
  const translated = new Set<string>();
  const entry = /^\s*("(?:[^"\\]|\\.)*") => \(("(?:[^"\\]|\\.)*"), ("(?:[^"\\]|\\.)*")\),$/gm;
  for (const area of ["workspace", "screens", "editor"]) {
    const catalog = readSource(`design/i18n/${area}.rs`);
    for (const match of catalog.matchAll(entry)) {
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
  const pick = /\bpick\([^,]+,\s*"(?:[^"\\]|\\.)*",\s*("(?:[^"\\]|\\.)*")/g;
  const missing = new Set<string>();
  for (const path of new Bun.Glob("**/*.rs").scanSync({ cwd: nativeSource })) {
    if (path.endsWith("tests.rs")) continue;
    const source = readSource(path).replace(/#\[cfg\(test\)\]\s*mod \w+\s*\{[\s\S]*?^\}/gm, "");
    for (const match of source.matchAll(pick)) {
      const english = JSON.parse(match[1]!) as string;
      if (/[a-z]/i.test(english) && !translated.has(english))
        missing.add(`${path} · ${english}`);
    }
  }
  expect([...missing]).toEqual([]);
});
