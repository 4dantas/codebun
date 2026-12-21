import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { fetchSkillDescriptions, fetchSkillPackage } from "../src/adapters/mcp/skill-package";

interface FixtureFile {
  text: string;
  mode?: string;
  servedText?: string;
}

const COMMIT = "a".repeat(40);
const ROOT_SHA = "b".repeat(40);
const FOLDER_SHA = "c".repeat(40);

let fetchSpy: { mockRestore: () => void } | undefined;
afterEach(() => fetchSpy?.mockRestore());

const blobSha = (text: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex");

const skillMarkdown = (name: string) => `---\nname: ${name}\ndescription: fixture\n---\nbody\n`;

function serveRepository(files: Record<string, FixtureFile>, isTruncated = false) {
  const requestedUrls: string[] = [];
  const tree = [
    { path: "skills/react-best-practices", mode: "040000", type: "tree", sha: FOLDER_SHA },
    ...Object.entries(files).map(([path, file]) => ({
      path,
      mode: file.mode ?? "100644",
      type: "blob",
      sha: blobSha(file.text),
      size: Buffer.byteLength(file.text),
    })),
  ];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    requestedUrls.push(url);
    if (url.endsWith("/commits/HEAD")) return new Response(COMMIT);
    if (url.includes("/git/trees/")) return Response.json({ sha: ROOT_SHA, truncated: isTruncated, tree });
    const path = decodeURIComponent(url.split(`/${COMMIT}/`)[1]!);
    const file = files[path]!;
    return new Response(file.servedText ?? file.text);
  }) as unknown as typeof fetch);
  return requestedUrls;
}

const fetchFixture = () =>
  fetchSkillPackage({ source: "vercel-labs/agent-skills", skillId: "vercel-react-best-practices" });

const skillPath = "skills/react-best-practices/SKILL.md";
const matchingSkill = { text: skillMarkdown("vercel-react-best-practices") };

test("finds the skill by frontmatter name and returns only its folder", async () => {
  const requestedUrls = serveRepository({
    [skillPath]: matchingSkill,
    "skills/react-best-practices/rules/a b.md": { text: "rule" },
    "skills/react-best-practices/run.sh": { text: "echo", mode: "100755" },
    "skills/other/SKILL.md": { text: skillMarkdown("other") },
    "README.md": { text: "readme" },
  });
  const skillPackage = await fetchFixture();
  expect(skillPackage.revision).toBe(FOLDER_SHA);
  expect(skillPackage.files.map((file) => [file.path, file.executable])).toEqual([
    ["SKILL.md", undefined],
    ["rules/a b.md", undefined],
    ["run.sh", true],
  ]);
  expect(new TextDecoder().decode(skillPackage.files[1]!.content)).toBe("rule");
  expect(
    requestedUrls.every((url) => /^https:\/\/(api\.github\.com|raw\.githubusercontent\.com)\//.test(url)),
  ).toBe(true);
});

test("accepts identical mirrored copies and rejects different ones", async () => {
  const mirrorPath = ".claude/skills/react-best-practices/SKILL.md";
  serveRepository({ [skillPath]: matchingSkill, [mirrorPath]: matchingSkill });
  expect((await fetchFixture()).files).toHaveLength(1);
  fetchSpy!.mockRestore();
  serveRepository({ [skillPath]: matchingSkill, [mirrorPath]: { text: `${matchingSkill.text}changed` } });
  await expect(fetchFixture()).rejects.toThrow("Ambiguous");
});

test.each([
  ["a missing skill", { [skillPath]: { text: skillMarkdown("another") } }, "not found"],
  [
    "a symlink",
    { [skillPath]: matchingSkill, "skills/react-best-practices/link": { text: "/etc/passwd", mode: "120000" } },
    "symlink",
  ],
  ["traversal", { [skillPath]: matchingSkill, "skills/react-best-practices/../escape": { text: "x" } }, "Unsafe"],
  [
    "altered content",
    { [skillPath]: matchingSkill, "skills/react-best-practices/a.md": { text: "good", servedText: "evil" } },
    "does not match",
  ],
  [
    "a longer body than listed",
    { [skillPath]: matchingSkill, "skills/react-best-practices/a.md": { text: "a", servedText: "aaaa" } },
    "too large",
  ],
  [
    "an oversized file",
    { [skillPath]: matchingSkill, "skills/react-best-practices/big": { text: "x".repeat(3 * 1024 * 1024) } },
    "too large",
  ],
  [
    "an LFS pointer",
    {
      [skillPath]: matchingSkill,
      "skills/react-best-practices/model": { text: "version https://git-lfs.github.com/spec/v1\n" },
    },
    "LFS",
  ],
  [
    "case colliding names",
    { [skillPath]: matchingSkill, "skills/react-best-practices/skill.md": { text: "x" } },
    "case",
  ],
])("rejects %s", async (_label, files, message) => {
  serveRepository(files);
  await expect(fetchFixture()).rejects.toThrow(message);
});

test("rejects a truncated repository listing", async () => {
  serveRepository({ [skillPath]: matchingSkill }, true);
  await expect(fetchFixture()).rejects.toThrow("too large");
});

test.each(["https://evil.test/a/b", "mintlify.com", "owner/..", "owner/repo/extra", "../repo"])(
  "rejects the unsupported source %s without any request",
  async (source) => {
    const requestedUrls = serveRepository({});
    await expect(fetchSkillPackage({ source, skillId: "x" })).rejects.toThrow("Unsupported");
    expect(requestedUrls).toEqual([]);
  },
);

test.each(["C:/foo", "aux.txt", "dir/NUL", "file:stream", "dir./file", "test "])(
  "rejects unsafe paths %s",
  async (path) => {
    serveRepository({ [skillPath]: matchingSkill, [`skills/react-best-practices/${path}`]: { text: "invalid" } });
    await expect(fetchFixture()).rejects.toThrow("Unsafe");
  },
);

test("ignores symlink manifests elsewhere and nested metadata names", async () => {
  serveRepository({
    [skillPath]: matchingSkill,
    "elsewhere/SKILL.md": { mode: "120000", text: "link" },
    "other/SKILL.md": { text: "---\nname: other\nmetadata:\n  name: vercel-react-best-practices\n---" },
  });
  expect((await fetchFixture()).files).toHaveLength(1);
});

test("rejects conflicting directory and file names and incomplete discovery", async () => {
  serveRepository({
    [skillPath]: matchingSkill,
    "skills/react-best-practices/Tools": { text: "" },
    "skills/react-best-practices/tools/run": { text: "" },
  });
  await expect(fetchFixture()).rejects.toThrow("case");
  fetchSpy!.mockRestore();
  const requests = serveRepository(
    Object.fromEntries(Array.from({ length: 301 }, (_, index) => [index + "/SKILL.md", matchingSkill])),
  );
  await expect(fetchFixture()).rejects.toThrow("too many");
  expect(requests).toHaveLength(2);
});

const describedSkill = (frontmatter: string) => ({ text: `---\n${frontmatter}\n---\nbody\n` });
const describeFixture = () => fetchSkillDescriptions("vercel-labs/agent-skills");

test("never reads skill metadata from body text after empty frontmatter", async () => {
  serveRepository({
    "skills/empty/SKILL.md": { text: "---\n---\nExample\nname: fake\ndescription: text in the body\n---\n" },
  });
  expect(await describeFixture()).toEqual([]);
});

test("describes every skill by downloading only the manifests", async () => {
  const requestedUrls = serveRepository({
    "skills/folded/SKILL.md": describedSkill("name: Folded Skill\ndescription: >-\n  first\n  second"),
    "skills/plain/SKILL.md": describedSkill("description: starts here\n  and continues"),
    "skills/loose/SKILL.md": describedSkill("name: loose\ndescription: Use when: testing"),
    "skills/nested/SKILL.md": describedSkill("name: nested\nmetadata:\n  name: folded-skill\n  description: no"),
    "skills/folded/rules.md": { text: "rule" },
  });
  expect(await describeFixture()).toEqual([
    { skillId: "folded-skill", description: "first second", path: "skills/folded/SKILL.md" },
    { skillId: "plain", description: "starts here and continues", path: "skills/plain/SKILL.md" },
    { skillId: "loose", description: "Use when: testing", path: "skills/loose/SKILL.md" },
  ]);
  expect(requestedUrls.filter((url) => url.includes(COMMIT + "/")).every((url) => url.endsWith("/SKILL.md"))).toBe(true);
  expect(requestedUrls).toHaveLength(6);
});

test("describes mirrored copies once and omits ids shared by different skills", async () => {
  const mirrored = describedSkill("name: mirrored\ndescription: same");
  serveRepository({
    "a/mirrored/SKILL.md": mirrored,
    "b/mirrored/SKILL.md": mirrored,
    "a/clash/SKILL.md": describedSkill("name: clash\ndescription: one"),
    "b/clash/SKILL.md": describedSkill("name: clash\ndescription: two"),
  });
  expect(await describeFixture()).toEqual([
    { skillId: "mirrored", description: "same", path: "a/mirrored/SKILL.md" },
  ]);
});

test.each([
  ["too many manifests", Array.from({ length: 101 }, (_, index) => [index + "/SKILL.md", matchingSkill])],
  ["an oversized manifest", [[skillPath, { text: "x".repeat(129 * 1024) }]]],
  [
    "oversized manifests together",
    Array.from({ length: 20 }, (_, index) => [index + "/SKILL.md", { text: "x".repeat(110 * 1024) }]),
  ],
] as [string, [string, FixtureFile][]][])("stops automatic discovery on %s", async (_label, files) => {
  const requestedUrls = serveRepository(Object.fromEntries(files));
  await expect(describeFixture()).rejects.toThrow("too many or oversized");
  expect(requestedUrls).toHaveLength(2);
});

test("describes nothing from a source that is not a GitHub repository", async () => {
  const requestedUrls = serveRepository({});
  await expect(fetchSkillDescriptions("mintlify.com")).rejects.toThrow("Unsupported");
  expect(requestedUrls).toEqual([]);
});
