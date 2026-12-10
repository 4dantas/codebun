import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = join(import.meta.dir, "..");
const trackedFiles = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root })
  .stdout.toString()
  .split("\0")
  .filter(Boolean);

const functionalDirective =
  /^(\/\/\s*@ts-(expect-error|ignore|nocheck)|\/\/\/\s*<reference|\/\*\s*[#@]__PURE__\s*\*\/|\/\*\*?\s*@jsxImportSource)/;

function typeScriptComments(path: string, text: string) {
  const scriptKind = path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, scriptKind);
  const commentRanges = new Map<number, ts.CommentRange>();
  const jsxTextSpans: [number, number][] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) jsxTextSpans.push([node.pos, node.end]);
    const leading = ts.getLeadingCommentRanges(text, node.pos) ?? [];
    const trailing = ts.getTrailingCommentRanges(text, node.end) ?? [];
    for (const range of [...leading, ...trailing]) commentRanges.set(range.pos, range);
    node.getChildren(source).forEach(visit);
  };
  visit(source);
  const insideJsxText = (position: number) =>
    jsxTextSpans.some(([start, end]) => position >= start && position < end);
  return [...commentRanges.values()]
    .filter((range) => !insideJsxText(range.pos))
    .map((range) => ({ position: range.pos, text: text.slice(range.pos, range.end) }))
    .filter((comment) => !functionalDirective.test(comment.text));
}

function rustComments(text: string) {
  const comments: { position: number; text: string }[] = [];
  const isIdentifierCharacter = (character: string | undefined) => /\w/.test(character ?? "");
  let index = 0;
  while (index < text.length) {
    const character = text[index]!;
    const next = text[index + 1];
    if (character === "/" && next === "/") {
      const lineEnd = text.indexOf("\n", index);
      const end = lineEnd < 0 ? text.length : lineEnd;
      comments.push({ position: index, text: text.slice(index, end) });
      index = end;
    } else if (character === "/" && next === "*") {
      const start = index;
      let depth = 1;
      index += 2;
      while (index < text.length && depth > 0) {
        if (text.startsWith("/*", index)) (depth++, (index += 2));
        else if (text.startsWith("*/", index)) (depth--, (index += 2));
        else index++;
      }
      comments.push({ position: start, text: text.slice(start, index) });
    } else if (
      character === "r" &&
      /^r#*"/.test(text.slice(index, index + 10)) &&
      (!isIdentifierCharacter(text[index - 1]) ||
        (text[index - 1] === "b" && !isIdentifierCharacter(text[index - 2])))
    ) {
      const hashes = text.slice(index + 1).match(/^#*/)![0];
      const closing = `"${hashes}`;
      const end = text.indexOf(closing, index + 2 + hashes.length);
      index = end < 0 ? text.length : end + closing.length;
    } else if (character === '"') {
      index++;
      while (index < text.length && text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
      index++;
    } else if (character === "'") {
      const characterLiteral = text
        .slice(index)
        .match(/^'(\\(x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'])'/);
      index += characterLiteral ? characterLiteral[0].length : 1;
    } else index++;
  }
  return comments;
}

function hashComments(text: string) {
  const comments: { position: number; text: string }[] = [];
  let position = 0;
  text.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    const isShebang = index === 0 && trimmed.startsWith("#!");
    const isShellcheckDirective = /^#\s*shellcheck\s+disable/.test(trimmed);
    if (trimmed.startsWith("#") && !isShebang && !isShellcheckDirective)
      comments.push({ position, text: trimmed });
    position += line.length + 1;
  });
  return comments;
}

function cssComments(text: string) {
  return [...text.matchAll(/\/\*[\s\S]*?\*\//g)].map((match) => ({
    position: match.index!,
    text: match[0],
  }));
}

function commentsIn(path: string, text: string) {
  if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(path)) return typeScriptComments(path, text);
  if (path.endsWith(".rs")) return rustComments(text);
  if (/\.(py|sh|toml|ya?ml)$/.test(path) || text.startsWith("#!")) return hashComments(text);
  if (path.endsWith(".css")) return cssComments(text);
  return [];
}

test("source files carry no comments, only functional directives", () => {
  expect(trackedFiles.length).toBeGreaterThan(500);
  const found: string[] = [];
  for (const path of trackedFiles) {
    if (/(^|\/)node_modules\/|\.(json|md|lock|svg|png|jpe?g|webp|ico|pdf|ttf|otf|woff2?|wav|mp3)$/.test(path))
      continue;
    const text = readFileSync(join(root, path), "utf8");
    for (const comment of commentsIn(path, text)) {
      const line = text.slice(0, comment.position).split("\n").length;
      found.push(`${path}:${line} ${comment.text.split("\n")[0]!.slice(0, 80)}`);
    }
  }
  expect(found).toEqual([]);
});
