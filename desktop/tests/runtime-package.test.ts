import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../src/adapters/process/process";
import {
  runtimePackage,
  runtimeVersion,
  verifyArchive,
} from "../src/host/machines/runtime-package";
import { installCommand } from "../src/host/machines/ssh-setup";

test("only supported platform markers select a pinned Bun package", () => {
  for (const [platform, name] of [
    ["Linux x86_64 default", "linux-x64-baseline"],
    ["Linux aarch64 default", "linux-aarch64"],
    ["Linux x86_64 musl", "linux-x64-musl-baseline"],
    ["Linux aarch64 musl", "linux-aarch64-musl"],
    ["Darwin x86_64 default", "darwin-x64-baseline"],
    ["Darwin arm64 default", "darwin-aarch64"],
  ] as const)
    expect(
      runtimePackage("Welcome\nCODEBUN_RUNTIME " + platform + "\r\n"),
    ).toBe(name);
  for (const platform of [
    "Linux s390x default",
    "Darwin arm64 musl",
    "Linux x86_64 default extra",
    "FreeBSD x86_64 default",
  ])
    expect(runtimePackage("CODEBUN_RUNTIME " + platform)).toBeUndefined();
  expect(runtimePackage("Linux x86_64 default")).toBeUndefined();
});

test("the desktop rejects failed downloads, oversized archives and mismatched digests", async () => {
  const name = "linux-x64-baseline";
  await expect(
    verifyArchive(new Response("missing", { status: 404 }), name),
  ).rejects.toThrow("unavailable");
  await expect(
    verifyArchive(
      new Response("oversize", { headers: { "content-length": "99999999" } }),
      name,
    ),
  ).rejects.toThrow("unavailable");
  await expect(verifyArchive(new Response("damaged"), name)).rejects.toThrow(
    "Invalid runtime package",
  );
});

async function prepareArchive(home: string, version: string) {
  const directory = join(home, "package/bin");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "bun"), "#!/bin/sh\necho " + version + "\n");
  const archive = await run(["tar", "-czf", "-", "package/bin/bun"], {
    cwd: home,
  });
  expect(archive.code).toBe(0);
  return archive.stdout;
}

test.skipIf(process.platform === "win32")(
  "a private install validates the binary, cleans up failures and leaves symbolic links untouched",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "codebun ssh home "));
    const directory = join(
      home,
      ".local/share/codebun/runtime",
      runtimeVersion,
    );
    const binary = join(directory, "bun");
    const install = (input: Buffer) =>
      run(["sh", "-c", installCommand], { env: { HOME: home }, input });
    try {
      const archive = await prepareArchive(home, runtimeVersion);
      const installed = await install(archive);
      expect(installed.code).toBe(0);
      expect(installed.stdout.toString().trim()).toBe(
        "CODEBUN_RUNTIME_INSTALLED",
      );
      expect((await stat(binary)).mode & 0o777).toBe(0o700);
      const original = await readFile(binary);
      expect(
        (await install(await prepareArchive(home, "0.0.0"))).code,
      ).not.toBe(0);
      expect((await install(Buffer.from("damaged"))).code).not.toBe(0);
      expect(await readFile(binary)).toEqual(original);
      expect(await readdir(directory)).toEqual(["bun"]);
      await rm(binary);
      const other = join(home, "original");
      await writeFile(other, "unchanged");
      await symlink(other, binary);
      expect((await install(archive)).code).not.toBe(0);
      expect(await readFile(other, "utf8")).toBe("unchanged");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
