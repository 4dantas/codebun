import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveChrome } from "../src/host/live/chrome";
import { findChrome } from "../src/host/live/chrome-installations";
import { BrowserPage } from "../src/host/live/browser-page";

function openTestPage(directory: string) {
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  const generated = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "1",
  ]);
  expect(generated.exitCode).toBe(0);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(cert) },
    fetch: () =>
      new Response("<input type=password id=target><input id=other><input id=hidden type=hidden>", {
        headers: { "content-type": "text/html" },
      }),
  });
}

async function evaluate(chrome: LiveChrome, expression: string) {
  return (await chrome.command("Runtime.evaluate", { expression, returnByValue: true })).result.value;
}

test.skipIf(!findChrome() || !Bun.which("openssl"))(
  "private fill binds to one visible HTTPS field and freezes subsequent agent capture",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "cb-test-tls-"));
    const server = openTestPage(directory);
    const chrome = await LiveChrome.launch();
    const page = new BrowserPage(chrome);
    const origin = server.url.origin;
    try {
      await chrome.command("Security.setIgnoreCertificateErrors", { ignore: true });
      await chrome.command("Page.navigate", { url: server.url.href });
      const deadline = Date.now() + 5000;
      while (!(await evaluate(chrome, "!!document.querySelector('#target')"))) {
        if (Date.now() > deadline) throw new Error("Local form did not load");
        await Bun.sleep(25);
      }
      await expect(page.prepareField("https://example.invalid", "#target")).rejects.toThrow();
      await expect(page.prepareField(origin, "input")).rejects.toThrow();
      await expect(page.prepareField(origin, "#hidden")).rejects.toThrow();
      const replaced = await page.prepareField(origin, "#target");
      await evaluate(chrome, "target.replaceWith(target.cloneNode())");
      await expect(replaced.execute("unused")).rejects.toThrow();
      await replaced.dispose();
      expect(await evaluate(chrome, "target.value")).toBe("");
      expect((await page.frame()).jpeg).toBeUndefined();
      const nextPage = new BrowserPage(chrome);
      const field = await nextPage.prepareField(origin, "#target");
      await evaluate(chrome, "other.focus()");
      expect(await field.execute("fixture only")).toEqual({ filled: true });
      await field.dispose();
      expect(await evaluate(chrome, "[target.value,other.value]")).toEqual(["fixture only", ""]);
      expect((await nextPage.frame()).jpeg).toBeUndefined();
      await expect(nextPage.act({ type: "view" })).rejects.toThrow();
      await expect(nextPage.prepareField(origin, "#other")).rejects.toThrow();
    } finally {
      page.close();
      server.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  },
  30000,
);
