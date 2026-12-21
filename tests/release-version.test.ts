import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertMatchingVersions, readVersions, versionedFiles, writeVersion } from "../scripts/release-version";

const root = join(import.meta.dir, "..");

test("every versioned file carries the same version", async () => {
  const versions = await readVersions();
  expect(versions.every(({ version }) => version !== undefined)).toBe(true);
  expect(new Set(versions.map(({ version }) => version)).size).toBe(1);
});

test("writeVersion moves every versioned file to the new version", async () => {
  const copy = await mkdtemp(join(tmpdir(), "codebun-release-version-"));
  try {
    for (const { path } of versionedFiles) {
      await mkdir(dirname(join(copy, path)), { recursive: true });
      await cp(join(root, path), join(copy, path));
    }
    await writeVersion("1.2.3-rc.1", copy);
    await assertMatchingVersions("1.2.3-rc.1", copy);
    const versions = await readVersions(copy);
    expect(versions.map(({ version }) => version)).toEqual(versionedFiles.map(() => "1.2.3-rc.1"));
    for (const invalid of ["next", "01.2.3", "1.2.3-rc..1", "1.2.3-01"])
      await expect(writeVersion(invalid, copy)).rejects.toThrow("Not a semantic version");
    const lastFile = join(copy, versionedFiles.at(-1)!.path);
    const lockfile = await Bun.file(lastFile).text();
    await Bun.write(lastFile, lockfile.replace('version = "1.2.3-rc.1"', 'version = "0.1.0"'));
    await expect(assertMatchingVersions("1.2.3-rc.1", copy)).rejects.toThrow(
      "desktop/native/Cargo.lock: 0.1.0 (expected 1.2.3-rc.1)",
    );
    await Bun.write(lastFile, "no version here");
    await expect(writeVersion("2.0.0", copy)).rejects.toThrow("No version found");
    expect((await readVersions(copy)).slice(0, -1).map(({ version }) => version)).toEqual(
      versionedFiles.slice(0, -1).map(() => "1.2.3-rc.1"),
    );
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});

test("reading and updating a Windows checkout preserves CRLF in both Cargo files", async () => {
  const checkout = await mkdtemp(join(tmpdir(), "codebun-windows-version-"));
  try {
    for (const { path } of versionedFiles) {
      const contents = await Bun.file(join(root, path)).text();
      await Bun.write(join(checkout, path), contents.replace(/\r?\n/g, "\r\n"));
    }
    const current = (await Bun.file(join(root, "package.json")).json()).version;
    await assertMatchingVersions(current, checkout);
    await writeVersion("1.2.3", checkout);
    await assertMatchingVersions("1.2.3", checkout);
    for (const filename of ["Cargo.toml", "Cargo.lock"]) {
      const contents = await Bun.file(join(checkout, "desktop/native", filename)).text();
      expect(contents).toContain('name = "codebun-ui"\r\nversion = "1.2.3"');
    }
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }
});
