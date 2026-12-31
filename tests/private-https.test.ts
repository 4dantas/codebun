import { expect, test } from "bun:test";
import { preparePrivateHttps } from "../src/adapters/mcp/private-https";
import { privateCommandSchema } from "../src/adapters/mcp/private-command";
import { validatePrivateValue } from "../src/adapters/mcp/private-approval";

const url = "https://api.example.test/path";
test("private HTTP requests pass just one authorization header to the transport and return only status", async () => {
  const calls: string[] = [];
  const action = preparePrivateHttps(
    { url, method: "POST", body: '{"public":true}' },
    async (request, credential) => {
      expect(request.url).toBe(url);
      expect(request.header).toBe("authorization");
      calls.push(credential);
      return { status: 307, body: credential };
    },
  );
  expect(action.destination).toBe(url);
  expect(action.operation).toContain('{"public":true}');
  expect(await action.execute("synthetic")).toEqual({ status: 307 });
  expect(calls).toEqual(["Bearer synthetic"]);
  const failure = preparePrivateHttps({ url }, async (_, credential) => {
    throw new Error(credential);
  });
  const message = await failure.execute("synthetic").catch((error) => String(error));
  expect(message).not.toContain("synthetic");
});

test("rejects ambiguous destinations, header injection, and unsafe command descriptions", () => {
  for (const address of [
    "http://host",
    "https://user:pass@host",
    "https://@host",
    "https://host#x",
    "https://host\\other",
    "https://host/\n",
    "https://127.1",
    "https://host:0",
    "https://host/\u202e",
  ]) {
    expect(() => preparePrivateHttps({ url: address })).toThrow();
  }
  for (const header of ["Host", "Cookie", "X-Forwarded-Host", "X-Test\nInjected", "Content-Length"]) {
    expect(() => preparePrivateHttps({ url, header })).toThrow();
  }
  expect(() => preparePrivateHttps({ url, body: "{}" })).toThrow();
  expect(() => preparePrivateHttps({ url, method: "POST", body: "not JSON" })).toThrow();
  for (const secret of ["", "a\n", "a\r", "a\0"]) expect(() => validatePrivateValue(secret)).toThrow();
  for (const command of ["-help", "a\nb", "a\u202eb", "a\u0000b"])
    expect(privateCommandSchema.safeParse({ command }).success).toBe(false);
});

test.skipIf(!Bun.which("openssl"))(
  "HTTPS transport validates a local test certificate and stops at a redirect without passing a reflected credential back",
  async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, resolve } = await import("node:path");
    const directory = mkdtempSync(join(tmpdir(), "cb-private-https-"));
    const key = join(directory, "key.pem");
    const cert = join(directory, "cert.pem");
    const generated = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]);
    expect(generated.exitCode).toBe(0);
    const paths: string[] = [];
    const headers: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      fetch(request) {
        paths.push(new URL(request.url).pathname);
        const header = request.headers.get("authorization");
        headers.push(header);
        return new Response(header, { status: 307, headers: { Location: "/elsewhere" } });
      },
    });
    try {
      const implementation = resolve("src/adapters/mcp/private-https.ts");
      const source = `import { preparePrivateHttps } from ${JSON.stringify(implementation)};
      const action = preparePrivateHttps({url: ${JSON.stringify(server.url.href)}});
      console.log(JSON.stringify(await action.execute("https-fixture")));`;
      const child = Bun.spawn([process.execPath, "-e", source], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(child.stdout).text();
      const error = await new Response(child.stderr).text();
      expect(await child.exited).toBe(0);
      expect(error).not.toContain("https-fixture");
      expect(JSON.parse(output)).toEqual({ status: 307 });
      expect(paths).toEqual(["/"]);
      expect(headers).toEqual(["Bearer https-fixture"]);
    } finally {
      server.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  },
  20000,
);
