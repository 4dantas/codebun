import { join } from "node:path";

export function productionOrigin() {
  const configuredOrigin = process.env.SITE_URL;
  if (configuredOrigin) {
    const url = new URL(configuredOrigin);
    if (url.protocol !== "https:" || url.href !== url.origin + "/")
      throw new Error(
        "SITE_URL must be an HTTPS origin without a path or credentials.",
      );
    return url.origin;
  }
  if (!process.env.CF_PAGES_URL) return;
  const hostname = new URL(process.env.CF_PAGES_URL).hostname;
  const project = hostname.match(/(?:^|\.)([a-z0-9-]+)\.pages\.dev$/)?.[1];
  if (!project)
    throw new Error(
      "Set SITE_URL to the public HTTPS origin for this deployment.",
    );
  return `https://${project}.pages.dev`;
}

export async function writeCrawlerFiles(
  directory: string,
  origin: string | undefined,
  paths: string[],
) {
  const rules = ["User-agent: *", "Allow: /"];
  if (origin) {
    rules.push("", `Sitemap: ${origin}/sitemap.xml`);
    const entries = paths
      .toSorted()
      .map((path) => `  <url><loc>${origin}${path}</loc></url>`);
    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join("\n")}
</urlset>
`;
    await Bun.write(join(directory, "sitemap.xml"), sitemap);
  }
  await Bun.write(join(directory, "robots.txt"), rules.join("\n") + "\n");
}
