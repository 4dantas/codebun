import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const production = ["src", "desktop/src"]
  .flatMap((folder) => [...new Bun.Glob(`${folder}/**/*.{ts,tsx}`).scanSync({ cwd: root })])
  .filter((path) => !/\.(test|fixture)\.tsx?$|\/node_modules\//.test(path));
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("the old CLI name stays out of source files and test fixtures", () => {
  const sourceFiles = new Bun.Glob("**/*.{ts,tsx,rs,json}");
  const folders = ["src", "tests", "scripts", "desktop/src", "desktop/native/src", "desktop/tests", "desktop/scripts"];
  const matches: string[] = [];
  for (const folder of folders) {
    for (const filename of sourceFiles.scanSync({ cwd: join(root, folder) })) {
      const path = join(folder, filename);
      if (/fox[ _-]?cli/i.test(read(path))) matches.push(path);
    }
  }
  expect(matches).toEqual([]);
});

const terminalCode = [
  /^desktop\/src\/features\/tests\/shared\.ts$/,
];

test("production code has no old product name, terminal colour switch or escape codes", () => {
  expect(production.length).toBeGreaterThan(200);
  const found: string[] = [];
  for (const path of production) {
    const lines = read(path).split("\n");
    lines.forEach((line, index) => {
      const at = `${path}:${index + 1}`;
      if (/codefox/i.test(line)) found.push(`${at} old product name (CodeBun)`);
      if (/NO_COLOR(?!"?\s*:)/.test(line)) found.push(`${at} NO_COLOR read by CodeBun`);
      if (
        /\\x1b|\\u001b|\\u\{1b\}|\\033|\\e\[/i.test(line) &&
        !terminalCode.some((pattern) => pattern.test(path))
      )
        found.push(`${at} ANSI escape code outside terminal code`);
    });
  }
  expect(found).toEqual([]);
});

const maxLines = 1200;
const frozen: Record<string, number> = {};

test(`no production file grows past ${maxLines} lines, and the frozen giants only shrink`, () => {
  const problems: string[] = [];
  for (const path of production) {
    const lines = read(path).split("\n").length - 1;
    const limit = frozen[path];
    if (limit === undefined && lines > maxLines)
      problems.push(`${path}: ${lines} lines (limit ${maxLines}); split it by area`);
    if (limit !== undefined && lines > limit)
      problems.push(`${path}: grew to ${lines} lines (frozen at ${limit}); move code out instead`);
    if (limit !== undefined && lines <= maxLines)
      problems.push(`${path}: now ${lines} lines; remove it from the frozen list`);
  }
  for (const path of Object.keys(frozen))
    if (!production.includes(path)) problems.push(`${path}: gone; remove it from the frozen list`);
  expect(problems).toEqual([]);
});

const repositoryPath =
  /(?<![\w/.:-])((?:src|desktop|tests|scripts|docs|assets|bin)\/[\w./@[\]-]*[\w\]])/g;
const markdownLink = /\]\(([^)#\s]+)(?:#[^)]*)?\)/g;

test("current docs only cite files and links that exist", () => {
  const docs = [...new Bun.Glob("docs/*.md").scanSync({ cwd: root })];
  expect(docs.length).toBeGreaterThan(5);
  const missing: string[] = [];
  for (const doc of docs) {
    const text = read(doc);
    const line = (index: number) => text.slice(0, index).split("\n").length;
    for (const match of text.matchAll(repositoryPath)) {
      const path = match[1]!;
      if (!existsSync(join(root, path)) && !existsSync(join(root, "desktop", path)))
        missing.push(`${doc}:${line(match.index!)} ${path}`);
    }
    for (const match of text.matchAll(markdownLink)) {
      const target = match[1]!;
      if (/^[a-z]+:/i.test(target)) continue;
      if (!existsSync(join(root, "docs", target)))
        missing.push(`${doc}:${line(match.index!)} link ${target}`);
    }
  }
  expect(missing.map((item) => relative(root, join(root, item)))).toEqual([]);
});

const singleSources = [
  {
    what: "date or number formatting",
    pattern: /Intl\.(DateTimeFormat|RelativeTimeFormat|NumberFormat)|\.toLocale(Date|Time)?String\(/,
    home: "src/presentation/format.ts",
    allowed: [/^src\/presentation\/format\.ts$/],
  },
  {
    what: "a child process",
    pattern: /Bun\.spawn|child_process/,
    home: "run()/git() in src/adapters/process/process.ts",
    allowed: [
      /^src\/adapters\/process\/process\.ts$/,
      /^src\/adapters\/engines\/rpc\.ts$/,
      /^src\/adapters\/process\/agent-scope\.ts$/,
      /^src\/adapters\/auth\/native\.ts$/,
      /^src\/adapters\/voice\/(voice-process|tones)\.ts$/,
      /^desktop\/src\/host\/workspace\/terminals\.ts$/,
      /^desktop\/src\/host\/windows\/native-window\.ts$/,
      /^desktop\/src\/host\/native\.ts$/,
      /^desktop\/src\/host\/windows\/notifications\.ts$/,
      /^desktop\/src\/host\/workspace\/search\.ts$/,
      /^desktop\/src\/features\/kernel\/services\.ts$/,
    ],
  },
  {
    what: "a text picked by locale in place",
    pattern: /(locale|language)(\(\))? [!=]== "(pt|en)" \?|\bpt\(\) \?/i,
    home: "the typed dictionaries (src/i18n/core.*.ts, remote-page/i18n/<area>.*.ts) or src/presentation/format.ts",
    allowed: [/^src\/presentation\/format\.ts$/],
  },
];

test("formatting, processes and locale texts go through their single source", () => {
  const found: string[] = [];
  for (const path of production)
    for (const rule of singleSources) {
      if (rule.allowed.some((pattern) => pattern.test(path))) continue;
      read(path)
        .split("\n")
        .forEach((line, index) => {
          if (rule.pattern.test(line)) found.push(`${path}:${index + 1} ${rule.what}: use ${rule.home}`);
        });
    }
  expect(found).toEqual([]);
});
