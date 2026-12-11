import { join } from "node:path";

export function productionOrigin() {
  const configuredOrigin = process.env.SITE_URL;
  if (configuredOrigin) {
    const url = new URL(configuredOrigin);
    if (url.protocol !== "https:" || url.href !== url.origin + "/")
      throw new Error("SITE_URL must be an HTTPS origin without a path or credentials.");
    return url.origin;
  }
  if (!process.env.CF_PAGES_URL) return;
  const hostname = new URL(process.env.CF_PAGES_URL).hostname;
  const project = hostname.match(/(?:^|\.)([a-z0-9-]+)\.pages\.dev$/)?.[1];
  if (!project) throw new Error("Set SITE_URL to the public HTTPS origin for this deployment.");
  return `https://${project}.pages.dev`;
}

export function addIndexingMetadata(html: string, origin: string | undefined) {
  const tags: string[] = [];
  if (process.env.CF_PAGES_BRANCH && process.env.CF_PAGES_BRANCH !== "main")
    tags.push('<meta name="robots" content="noindex">');
  if (origin) {
    tags.push(
      `<link rel="canonical" href="${origin}/">`,
      `<meta property="og:url" content="${origin}/">`,
      `<meta property="og:image" content="${origin}/assets/share-card.png">`,
      `<meta name="twitter:image" content="${origin}/assets/share-card.png">`,
    );
  }
  const application = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "CodeBun",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Linux",
    description: "A lightweight native workspace in Rust and Bun for cross-agent orchestration. Parallel Git worktrees, independent review, smart routing, and zero token markup.",
    license: "https://github.com/4dantas/codebun/blob/main/LICENSE",
    url: origin && origin + "/",
    sameAs: "https://github.com/4dantas/codebun",
  };
  tags.push(`<script type="application/ld+json">${JSON.stringify(application)}</script>`);
  return html.replace("</head>", "  " + tags.join("\n  ") + "\n</head>");
}

export async function writeCrawlerFiles(directory: string, origin: string | undefined) {
  const rules = ["User-agent: *", "Allow: /"];
  if (origin) {
    rules.push("", `Sitemap: ${origin}/sitemap.xml`);
    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url></urlset>\n`;
    await Bun.write(join(directory, "sitemap.xml"), sitemap);
  }
  await Bun.write(join(directory, "robots.txt"), rules.join("\n") + "\n");
}
