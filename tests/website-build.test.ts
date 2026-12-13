import { expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const root = join(import.meta.dir, "..");

test("the homepage ships its own badge styles even when styles.css is cached", async () => {
  const project = await mkdtemp(join(tmpdir(), "codebun-website-"));
  try {
    await cp(join(root, "website"), join(project, "website"), {
      recursive: true,
      filter: (path) => basename(path) !== "dist" && !basename(path).startsWith(".build-"),
    });
    for (const script of ["scripts/build-website.ts", "scripts/website-indexing.ts"])
      await cp(join(root, script), join(project, script));

    const build = Bun.spawnSync([process.execPath, "scripts/build-website.ts"], { cwd: project });
    expect(build.exitCode, build.stderr.toString()).toBe(0);

    const output = join(project, "website", "dist");
    const homepage = await Bun.file(join(output, "index.html")).text();
    const styles = await Bun.file(join(output, "styles.css")).text();
    expect(homepage.includes('href="styles.css"')).toBe(false);
    expect(styles).toContain(".launch-badges");
    expect(homepage.includes(`<style>${styles}</style>`)).toBe(true);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
