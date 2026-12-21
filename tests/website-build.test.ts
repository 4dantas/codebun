import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildWebsite } from "../scripts/build-website";

test("the homepage ships its own badge styles even when styles.css is cached", async () => {
  const output = await mkdtemp(join(import.meta.dir, "../website/.build-styles-"));
  try {
    await buildWebsite(output, undefined);
    const homepage = await Bun.file(join(output, "index.html")).text();
    const styles = await Bun.file(join(output, "styles.css")).text();
    expect(homepage.includes('href="/styles.css"')).toBe(false);
    expect(styles).toContain(".launch-badges");
    expect(homepage.includes(`<style>${styles}</style>`)).toBe(true);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}, 30000);
