import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SkillLibrary } from "../src/adapters/mcp/skill-library";
import { writeSkill } from "./helpers";
import {
  listManagedSkills,
  normalizeSkillName,
  removeManagedSkill,
  toggleManagedSkill,
} from "../src/adapters/mcp/skills";

const reference = { source: "publisher/repo", skillId: "sample" };
const previousRoot = process.env.CODEBUN_REGISTRY_DIR;
let root: string;
let version: string;
const document = "---\nname: sample\ndescription: Sample\n---\n# Example";
function library() {
  return new SkillLibrary(async () => ({
    files: [
      { path: "SKILL.md", content: Buffer.from(document) },
      { path: "scripts/helper", content: Buffer.from(version), executable: true },
    ],
    revision: version,
  }));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codebun-skills-"));
  process.env.CODEBUN_REGISTRY_DIR = root;
  version = "first";
});

afterEach(async () => {
  if (previousRoot === undefined) delete process.env.CODEBUN_REGISTRY_DIR;
  else process.env.CODEBUN_REGISTRY_DIR = previousRoot;
  await rm(root, { recursive: true, force: true });
});

test("installs the reviewed bytes once and updates only the matching source with project preferences intact", async () => {
  const skills = library();
  const preview = await skills.preview(reference);
  expect(preview.files).toEqual(["SKILL.md", "scripts/helper"]);
  expect(preview.status).toBe("install");
  expect(await listManagedSkills()).toEqual([]);
  version = "second";
  const installed = await skills.install(preview.token!);
  expect(installed.source).toBe("https://skills.sh/publisher/repo/sample");
  await expect(skills.install(preview.token!)).rejects.toThrow();
  const helper = join(root, "skills/sample/scripts/helper");
  expect(await readFile(helper, "utf8")).toBe("first");
  if (process.platform !== "win32") expect((await stat(helper)).mode & 0o100).toBeTruthy();
  await toggleManagedSkill("sample", false, root);
  const update = await skills.preview(reference);
  expect(update.status).toBe("update");
  expect((await skills.install(update.token!)).disabledProjects).toEqual([root]);
  expect(await readFile(helper, "utf8")).toBe("second");
  expect((await skills.preview(reference)).status).toBe("current");
  expect((await skills.preview({ ...reference, source: "another/repo" })).status).toBe("conflict");
  expect((await skills.preview({ name: "sample" })).markdown).toBe(document);
  await removeManagedSkill("sample");
  expect(await listManagedSkills()).toEqual([]);
  await expect(stat(helper)).rejects.toThrow();
});

test("does not replace a legacy or concurrently created skill with the same name", async () => {
  const skills = library();
  const preview = await skills.preview(reference);
  const localPath = await writeSkill("sample", "Local\n");
  await expect(skills.install(preview.token!)).rejects.toThrow();
  expect((await skills.preview(reference)).status).toBe("conflict");
  expect(await readFile(localPath, "utf8")).toBe("Local\n");
  await expect(removeManagedSkill("..")).rejects.toThrow();
});

test("rejects an update if local changes were made after review", async () => {
  const skills = library();
  const installed = await skills.install((await skills.preview(reference)).token!);
  version = "second";
  const next = await skills.preview(reference);
  await writeFile(installed.path, "Edited locally");
  await expect(skills.install(next.token!)).rejects.toThrow();
  expect(await readFile(installed.path, "utf8")).toBe("Edited locally");
});

test("imports a complete local folder, rejects symlinks and unsafe names", async () => {
  const directory = join(root, "import");
  await mkdir(directory);
  await writeFile(join(directory, "SKILL.md"), document);
  await writeFile(join(directory, "logo.png"), Uint8Array.of(0, 255));
  const skills = library();
  const preview = await skills.preview({ directory });
  await skills.install(preview.token!);
  expect([...(await readFile(join(root, "skills/sample/logo.png")))]).toEqual([0, 255]);
  await writeFile(join(directory, "SKILL.md"), "---\nname: ..\n---\n# Title");
  await expect(skills.preview({ directory })).rejects.toThrow();
  if (process.platform !== "win32") {
    await writeFile(join(directory, "SKILL.md"), document);
    await symlink(root, join(directory, "link"));
    await expect(skills.preview({ directory })).rejects.toThrow();
  }
});

test("block descriptions reach the skill list, including skills registered before without one", async () => {
  await writeSkill("reviewer", "---\nname: reviewer\ndescription: >\n  Reviews code\n  before merging\n---\n");
  const [skill] = await listManagedSkills();
  expect(skill?.description).toBe("Reviews code before merging");
  await writeFile(join(root, "skills.json"), JSON.stringify([{ ...skill, description: undefined }]));
  expect((await listManagedSkills())[0]?.description).toBe("Reviews code before merging");
});

test("accents become plain letters in skill names", () => {
  expect(["Revisão de código", "ação", "aço"].map(normalizeSkillName)).toEqual(["revisao-de-codigo", "acao", "aco"]);
});
