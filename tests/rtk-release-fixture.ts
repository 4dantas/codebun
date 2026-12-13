import { createHash } from "node:crypto";
import { fakeTarGzip } from "./tar-fixture";

const asset = "rtk-oss-x86_64-unknown-linux-musl.tar.gz";
const releaseUrl = "https://api.github.com/repos/rtk-ai/rtk/releases/latest";
const downloadUrl = `https://github.com/rtk-ai/rtk/releases/download/v1.3.0/${asset}`;
const executable = `#!/bin/sh
case "$1 $2" in
  "--version ") echo "rtk 1.3.0" ;;
  "rewrite --help") exit 0 ;;
  *) exit 1 ;;
esac
`;

export function fakeRtkRelease(
  options: {
    digest?: string;
    executable?: string;
    download?: (archive: Buffer) => Response;
  } = {},
) {
  const archive = fakeTarGzip([
    { name: "rtk", content: options.executable ?? executable },
    { name: "LICENSE", content: "Apache-2.0" },
  ]);
  const digest =
    options.digest ??
    `sha256:${createHash("sha256").update(archive).digest("hex")}`;
  const requests: string[] = [];
  const fetcher = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push(url);
      if (url === releaseUrl)
        return Response.json({
          tag_name: "v1.3.0",
          assets: [
            {
              name: asset.replace("rtk-oss", "rtk"),
              browser_download_url: "https://example.invalid/full-edition",
            },
            {
              name: asset,
              browser_download_url: downloadUrl,
              size: archive.length,
              digest,
            },
          ],
        });
      if (url === downloadUrl)
        return options.download?.(archive) ?? new Response(archive);
      throw new Error(`Unexpected request: ${url}`);
    },
    { preconnect: () => {} },
  );
  return { fetcher, requests, releaseUrl, downloadUrl };
}
