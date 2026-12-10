import { describe, expect, test } from "bun:test";
import {
  fileLinkFromHref,
  fileLinkHref,
  locateFile,
  parseFileLink,
  resolveFileLink,
} from "./document-links";

describe("local file destinations", () => {
  test.each([
    ["/work/report.md", { path: "/work/report.md" }],
    [
      "/work/build/stable-linux-x64/",
      { path: "/work/build/stable-linux-x64/" },
    ],
    ["docs/", { path: "docs/" }],
    ["file:///work/report.md", { path: "/work/report.md" }],
    ["file:///work/report.md#L10-L20", { path: "/work/report.md", line: 10 }],
    [
      "file://localhost/work/a%20b.ts:4:2",
      { path: "/work/a b.ts", line: 4, column: 2 },
    ],
    ["file:///C:/work/a.ts#L5", { path: "C:/work/a.ts", line: 5 }],
    ["docs/my%20report.pdf", { path: "docs/my report.pdf" }],
    ["/work/a (1).png", { path: "/work/a (1).png" }],
    ["src/a.ts:42:8", { path: "src/a.ts", line: 42, column: 8 }],
    ["src/a.ts:10-20", { path: "src/a.ts", line: 10 }],
    ["src/a.ts:10:2-20:5", { path: "src/a.ts", line: 10, column: 2 }],
    ["./src/a.ts#L12-L18", { path: "./src/a.ts", line: 12 }],
    ["../app.py#L3C2", { path: "../app.py", line: 3, column: 2 }],
    ["../app.py#L3C2-L9C10", { path: "../app.py", line: 3, column: 2 }],
    ["src/a.ts#l15", { path: "src/a.ts", line: 15 }],
    ["C:\\work\\a.ts:12", { path: "C:\\work\\a.ts", line: 12 }],
    ["/work/my%23file.md", { path: "/work/my#file.md" }],
  ] as const)("recognizes %s without granting access", (href, expected) => {
    expect(parseFileLink(href)).toEqual(expected);
    expect(fileLinkFromHref(fileLinkHref(expected))).toEqual(expected);
  });
  test.each([
    "javascript:alert(1)",
    "javascript%3aalert(1)",
    "java%0ascript:alert(1)",
    "data:text/html,a",
    "blob:https://example.com/a",
    "https://example.com/a.pdf",
    "file://evil.com/etc/passwd",
    "file:relative.md",
    "views://a",
    "vscode://a",
    "//example.com/a",
    "%2f%2fevil.com/a.md",
    "\\\\server\\a.md",
    "#chapter",
    "~/private.md",
    "note",
    "a.md?download=1",
    "a.ts:0",
    "a.ts:12:0",
    "a.ts:99999999999999999999",
    "a%00.md",
    "a%0a.md",
    "bad%xy.md",
  ])(
    "rejects a scheme, unsafe/ambiguous path or invalid location: %s",
    (href) => expect(parseFileLink(href)).toBeUndefined(),
  );
  test("encoded file fragments reject invalid paths and locations", () => {
    for (const invalidLink of [
      { path: "javascript:alert(1)" },
      { path: "//evil/a" },
      { path: "/a", line: -1 },
      { path: "/a", column: 1 },
      { path: 4 },
      null,
    ])
      expect(
        fileLinkFromHref(
          "#codebun-file=" + encodeURIComponent(JSON.stringify(invalidLink)),
        ),
      ).toBeUndefined();
  });
  test("a name written without its folders is the project file ending in it", () => {
    const knownPaths = [
      "desktop/src/agent/Composer.tsx",
      "src/ui/Composer.tsx.bak",
      "settings/index.tsx",
      "desktop/settings/index.tsx",
    ];
    expect(locateFile("Composer.tsx", knownPaths)).toBe(
      "desktop/src/agent/Composer.tsx",
    );
    expect(locateFile("settings/index.tsx", knownPaths)).toBe(
      "settings/index.tsx",
    );
    expect(locateFile("missing.ts", knownPaths)).toBeUndefined();
  });
  test("relative paths require the conversation directory and preserve symlink traversal for the host", () => {
    expect(resolveFileLink({ path: "docs/a.md", line: 3 }, "/work")).toEqual({
      path: "/work/docs/a.md",
      line: 3,
    });
    expect(resolveFileLink({ path: "./docs/a.md" }, "/work/")).toEqual({
      path: "/work/docs/a.md",
    });
    expect(resolveFileLink({ path: "link/../outside.md" }, "/work")).toEqual({
      path: "/work/link/../outside.md",
    });
    expect(resolveFileLink({ path: "a.md" })).toBeUndefined();
    expect(resolveFileLink({ path: "/other/a.md" }, "/work")).toEqual({
      path: "/other/a.md",
    });
  });
  test("locateFile handles case-insensitive paths and leading ./ while preferring exact matches", () => {
    const knownPaths = [
      "README.md",
      "packages/app/docs/SPEC.md",
      "docs/spec.md",
      "src/Other/Case.ts",
    ];
    expect(locateFile("./readme.md", knownPaths)).toBe("README.md");
    expect(locateFile("docs/spec.md", knownPaths)).toBe("docs/spec.md");
    expect(locateFile("other/case.ts", knownPaths)).toBe("src/Other/Case.ts");
  });
});
