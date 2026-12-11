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

The build minifies the page scripts and styles, copies referenced assets and license notices,
and compresses the 3D mesh with gzip. The browser unpacks the mesh when the mascot is visible.
The poster, turn sequence and texture ship as WebP. Cloudflare can negotiate HTTP compression
for HTML, CSS, JavaScript and SVG when serving the site.
