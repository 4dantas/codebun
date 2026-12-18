import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addIndexingMetadata,
  writeCrawlerFiles,
} from "../scripts/website-indexing";

const website = join(import.meta.dir, "../website");
const origin = "https://codebun.example";

test("the homepage is the only page in the sitemap and canonical metadata", async () => {
  const homepage = await Bun.file(join(website, "index.html")).text();
  expect(homepage).not.toContain('href="/docs/');
  const directory = await mkdtemp(join(tmpdir(), "codebun-website-"));
  try {
    await writeCrawlerFiles(directory, origin);
    const sitemap = await Bun.file(join(directory, "sitemap.xml")).text();
    expect(Array.from(sitemap.matchAll(/<loc>([^<]+)<\/loc>/g), ([, location]) => location)).toEqual([`${origin}/`]);
    const page = addIndexingMetadata(homepage, origin);
    expect(page).toContain(`rel="canonical" href="${origin}/"`);
    expect(page).toContain(`property="og:url" content="${origin}/"`);
    expect(page).toContain('"@type":"SoftwareApplication"');
    expect(addIndexingMetadata(homepage, undefined)).not.toContain('rel="canonical"');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
