import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBrowserWorker } from "../src/host/live/browser-worker";
import { findChrome } from "../src/host/live/chrome-installations";
import { openConfiguredBrowser, workerPath } from "../src/host/live/remote-browser";

const loopback = "127.0.0.1";

function pair(directory: string) {
  const script = join(import.meta.dir, "../scripts/pair-browser.sh");
  const command = Bun.spawnSync(["bash", script, loopback, "9443", directory]);
  if (command.exitCode) throw new Error(command.stderr.toString());
}

test.skipIf(!Bun.which("openssl") || !Bun.which("bash") || !findChrome())(
  "an authenticated remote worker shares one isolated page, denies unknown peers and never downgrades",
  async () => {
    const temporary = mkdtempSync(join(tmpdir(), "live-worker-"));
    const trusted = join(temporary, "trusted");
    const client = join(trusted, "client");
    const other = join(temporary, "other");
    pair(trusted);
    pair(other);
    const server = startBrowserWorker(loopback, 0, join(trusted, "server"));
    const website = Bun.serve({
      hostname: loopback,
      port: 0,
      fetch: () =>
        new Response('<body style="margin:0" onclick="this.style.backgroundColor=\'green\'">test</body>', {
          headers: { "Content-Type": "text/html" },
        }),
    });
    const endpoint = `wss://${loopback}:${server.port}`;
    try {
      const configure = (directory: string, address: string) =>
        writeFileSync(join(directory, "worker"), address);
      configure(client, endpoint);
      const page = await openConfiguredBrowser(client);
      try {
        expect(page.remote).toBe(true);
        const screenshot = await page.act({ type: "open", url: website.url.href });
        const before = await page.frame();
        expect(before.jpeg).toBe(screenshot.jpeg);
        expect(await page.frame(before.sequence)).not.toHaveProperty("jpeg");
        await page.dispatch({ type: "click", x: 10, y: 10 });
        const after = await page.act({ type: "view" });
        expect(after.jpeg).not.toBe(screenshot.jpeg);
        expect((await page.frame()).jpeg).toBe(after.jpeg);
      } finally {
        page.close();
      }
      const ca = readFileSync(join(client, "ca.pem"));
      await expect(
        fetch(`https://${loopback}:${server.port}${workerPath}`, {
          headers: { "X-CodeBun-Browser": "1" },
          tls: { ca, rejectUnauthorized: true },
        }),
      ).rejects.toThrow();
      const outsider = join(other, "client");
      configure(outsider, endpoint);
      await expect(openConfiguredBrowser(outsider)).rejects.toThrow();
      writeFileSync(join(outsider, "ca.pem"), ca);
      await expect(openConfiguredBrowser(outsider)).rejects.toThrow();
      configure(client, endpoint.replace("wss:", "ws:"));
      await expect(openConfiguredBrowser(client)).rejects.toThrow("wss");
    } finally {
      await server.stop(true);
      await website.stop(true);
      rmSync(temporary, { recursive: true, force: true });
    }
  },
  40000,
);
