# CodeBun website

Use Bun and Node.js 22.23.4 or newer. Install dependencies with `bun install --frozen-lockfile`.
Run `bun run website:check` to check the Astro components and TypeScript.
Run `bun run website:build` from the repository root to generate `website/dist/`.
The folder contains the complete static site and can be uploaded directly to Cloudflare Pages.
For Git integration, use the same build command and set the build output directory to `website/dist`.

The build renders static HTML with Astro, minifies scripts and styles,
copies referenced assets and license notices, and compresses the 3D mesh with gzip.
The homepage preloads the WebP poster. With motion enabled, the browser loads the 3D
mascot on first contact on touchscreens and when it enters the viewport on desktop.
Cloudflare can negotiate HTTP compression for HTML, CSS, JavaScript and SVG.

Serve `website/dist` as the site root to check it locally, for example with
`python3 -m http.server 8080 --directory website/dist` from the repository root.

## Pages and translations

The home page, catalog, feature pages and 404 share `website/src/layouts/Site.astro`.
The catalog and `website/src/pages/features/[slug].astro` read the same feature list.
Each entry defines a URL slug, category, introduction, three guided steps and an optional documentation link.
The examples use screenshots or simulated activity and make no agent calls.
All steps remain readable without JavaScript.

English is the only published language. Its content lives in `website/src/locales/en/`.
`site.ts` holds navigation and interface labels, `Home.astro` holds the landing content and
`features.ts` holds the catalog and walkthrough copy. The shared types in `website/src/features.ts`
define the feature and scene structure.

Run `bun test tests/website-indexing.test.ts tests/website-platform.test.ts` to verify the
static routes, agent guides, canonical URLs, sitemap and desktop platform selection.

## Desktop downloads

The install section suggests Linux x64, Windows x64 or macOS on Apple Silicon
from browser platform signals and architecture hints when available. Visitors can
override the suggestion. Mobile devices and known incompatible architectures start
with no selection. Without JavaScript the page shows instructions for all platforms.

Near the install section, the browser requests the latest public GitHub release metadata.
Direct download links appear only for matching archives. When a package is absent,
the page links to the build workflow. If GitHub cannot be reached, visitors can
inspect the release manually. The browser never starts a download automatically.

## Search and agent discovery

Pages supplies the deployment URL at build time. The build uses the project's stable
`pages.dev` address for the canonical URL, sitemap and sharing image. For a custom
domain, set `SITE_URL` to its HTTPS origin in the production and preview environments.
For a direct upload, set the same variable before running the build locally.

The XML sitemap covers the homepage, the feature catalog and each published feature.
Branch previews include a noindex directive. Local builds without a public origin
omit the XML sitemap and canonical tags and use root-relative links.

The build combines `website/llms.txt` with the English feature and installer data.
It generates a discovery guide at `/llms.txt`, a combined reference at `/llms-full.txt`,
a machine-readable catalog at `/features.json` and Markdown at `/index.md`,
`/features.md` and `/features/<slug>.md`. Each public page advertises its Markdown
alternative and includes JSON-LD for the site, desktop app and current page.
