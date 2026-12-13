# CodeBun website

Run `bun run website:build` from the repository root to generate `website/dist/`.
The folder contains the complete static site and can be uploaded directly to Cloudflare Pages.
For Git integration, connect the GitHub repository to a Pages project and use these settings:

| Setting | Value |
| --- | --- |
| Production branch | `main` |
| Root directory | Repository root (leave blank) |
| Build command | `bun run website:build` |
| Output directory | `website/dist` |

With branch previews enabled, a pull request from this repository gets its own preview URL.
Merging into `main` publishes the production site. Desktop releases use a separate tag workflow.

The build embeds the minified main stylesheet in the homepage so a cached stylesheet
cannot override a new layout. The 404 page still uses the separate `styles.css` file.
The build also minifies scripts, copies assets and license notices, and compresses the
3D mesh with gzip. The browser unpacks the mesh when the mascot is visible.
The poster, turn sequence and texture ship as WebP. Cloudflare can negotiate HTTP compression
for HTML, CSS, JavaScript and SVG when serving the site.

## Search and agent discovery

Pages supplies the deployment URL at build time. The build uses the project's stable
`pages.dev` address for the canonical URL, sitemap and sharing image. For a custom
domain, set `SITE_URL` to its HTTPS origin in the production and preview environments.
For a direct upload, set the same variable before running the build locally.

Production serves `/robots.txt`, `/sitemap.xml` and `/llms.txt`. The sitemap lists
the homepage. The agent guide links to the public Markdown documentation. Branch
previews include a noindex directive. Local builds without a public origin omit
the sitemap and absolute URL metadata.
