import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { autopilotRecipe, guestLaunchArguments } from "../recipe";

const CONTEXT_DIRECTORY = join(import.meta.dir, "..");

async function listContextFiles(directory: string, ignored: ReadonlySet<string>): Promise<string[]> {
  const entries = await readdir(join(CONTEXT_DIRECTORY, directory), { withFileTypes: true });
  const paths = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name).split(sep).join("/");
    if (ignored.has(path)) return [];
    if (entry.isDirectory()) return listContextFiles(path, ignored);
    expect(entry.isFile()).toBe(true);
    return [path];
  }));
  return paths.flat();
}

test("embeds every build context file with its exact contents", async () => {
  const ignoreFile = await readFile(join(CONTEXT_DIRECTORY, ".containerignore"), "utf8");
  const ignored = new Set(ignoreFile.trim().split("\n"));
  const files = await listContextFiles("", ignored);
  expect(Object.keys(autopilotRecipe).sort()).toEqual(files.sort());
  await Promise.all(files.map(async (path) => {
    expect(autopilotRecipe[path]).toBe(await readFile(join(CONTEXT_DIRECTORY, path), "utf8"));
  }));
});

test("uses Podman's read-only tmpfs defaults with krun", () => {
  expect(guestLaunchArguments).toContain("--read-only");
  expect(guestLaunchArguments).not.toContain("--read-only-tmpfs=false");
  expect(guestLaunchArguments).toContain("--security-opt=no-new-privileges");
});
