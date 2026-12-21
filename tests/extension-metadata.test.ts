import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionMetadata } from "../src/adapters/github/extension-metadata";

const source = "Owner/Repository";
const repository = { owner: "Owner", stars: 4, description: "Shared repository" };
const skills = [{ skillId: "sample", description: "Specific skill", path: "sample/SKILL.md" }];
const markdown = "# Readme";
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codebun-metadata-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function resources() {
  return {
    repository: mock(async () => repository),
    skills: mock(async () => skills),
    readme: mock(async () => markdown),
  };
}

async function offline(): Promise<never> {
  throw new Error("offline");
}

test("coalesces requests per source and fetches optional documents only when requested", async () => {
  const requests = resources();
  const metadata = new ExtensionMetadata(directory, requests);
  const [first, second] = await Promise.all([metadata.describe(source), metadata.describe(source.toLowerCase())]);
  expect(first.repository).toEqual(repository);
  expect(second.source).toBe(source.toLowerCase());
  expect(requests.repository).toHaveBeenCalledTimes(1);
  expect(requests.skills).not.toHaveBeenCalled();
  expect(requests.readme).not.toHaveBeenCalled();
  expect((await metadata.describe(source, true)).skills).toEqual(skills);
  expect(requests.repository).toHaveBeenCalledTimes(1);
  expect(await metadata.readme(source)).toEqual({ markdown, stale: false });
  const reopened = new ExtensionMetadata(directory, { repository: offline, skills: offline, readme: offline });
  expect(await reopened.describe(source, true)).toEqual({ source, repository, skills, stale: false });
  expect(await reopened.readme(source)).toEqual({ markdown, stale: false });
});

test("returns saved metadata offline after expiry and backs off subsequent attempts", async () => {
  const metadata = new ExtensionMetadata(directory, resources());
  await metadata.describe(source, true);
  await metadata.readme(source);
  for (const resource of ["repositories", "skills", "readmes"]) {
    const folder = join(directory, resource);
    const file = join(folder, (await readdir(folder))[0]!);
    const record = await Bun.file(file).json();
    await Bun.write(file, JSON.stringify({ ...record, savedAt: 1 }));
  }
  const refresh = mock(offline);
  const reopened = new ExtensionMetadata(directory, { repository: refresh, skills: offline, readme: offline });
  expect(await reopened.describe(source, true)).toEqual({ source, repository, skills, stale: true });
  expect(await reopened.readme(source)).toEqual({ markdown, stale: true });
  expect((await reopened.describe(source)).stale).toBe(true);
  expect(refresh).toHaveBeenCalledTimes(1);
  await reopened.describe(source, false, true);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("keeps successful resources when the other request fails", async () => {
  const metadata = new ExtensionMetadata(directory, { ...resources(), skills: offline });
  expect(await metadata.describe(source, true)).toMatchObject({ repository, stale: false });
  const other = new ExtensionMetadata(directory, { ...resources(), repository: offline });
  expect((await other.describe("other/repo", true)).skills).toEqual(skills);
  expect((await other.describe("other/repo")).repository).toBeUndefined();
});

test("rejects invalid sources before cache lookup and network access", async () => {
  const requests = resources();
  const metadata = new ExtensionMetadata(directory, requests);
  for (const invalid of ["owner/..", "a/b/c", "https://github.com/owner/repo", "foo/bar?token=1"]) {
    await expect(metadata.describe(invalid, true)).rejects.toThrow("Invalid");
    await expect(metadata.readme(invalid)).rejects.toThrow("Invalid");
  }
  expect(requests.repository).not.toHaveBeenCalled();
  expect(requests.readme).not.toHaveBeenCalled();
  expect(requests.skills).not.toHaveBeenCalled();
});
