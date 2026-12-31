import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const archive = "CodeBun-macos-arm64.zip";
const installer = join(import.meta.dir, "../install.sh");
const launcher = "CodeBun.app/Contents/MacOS/CodeBun";

async function createMacTools(directory: string) {
  const tools = {
    uname: 'case "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac',
    shasum: 'test "$1 $2" = "-a 256" && sha256sum "$3"',
    ditto: 'test "$1 $2" = "-x -k" && unzip -q "$3" -d "$4"',
  };
  for (const [name, command] of Object.entries(tools)) {
    await writeFile(join(directory, name), `#!/bin/sh\n${command}\n`, { mode: 0o755 });
  }
}

async function createMacArchive(directory: string) {
  for (const binary of [launcher, "CodeBun.app/Contents/MacOS/bun", "CodeBun.app/Contents/Resources/app/native/codebun-ui"]) {
    const path = join(directory, binary);
    await Bun.write(path, "new release");
    await chmod(path, 0o755);
  }
  await Bun.write(join(directory, "CodeBun.app/Contents/Resources/app/bun/native.js"), "host");
  expect(Bun.spawnSync(["zip", "-qr", archive, "CodeBun.app"], { cwd: directory }).exitCode).toBe(0);
  const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(join(directory, archive)).arrayBuffer()).digest("hex");
  await writeFile(join(directory, "SHA256SUMS"), `${digest}  ${archive}\n`);
}

test.if(process.platform === "linux")("the Mac installer only replaces the previous bundle after verifying the release ZIP", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-installer-"));
  try {
    const home = join(directory, "Mac user");
    const installed = join(home, "Applications", launcher);
    await mkdir(home);
    await Bun.write(installed, "previous release");
    await chmod(installed, 0o755);
    await createMacTools(directory);
    await createMacArchive(directory);
    const install = () => Bun.spawnSync(["sh", installer], {
      env: { HOME: home, CODEBUN_RELEASE_URL: pathToFileURL(directory).href, PATH: directory + ":/usr/bin:/bin" },
    });
    const verified = await Bun.file(join(directory, archive)).arrayBuffer();
    await writeFile(join(directory, archive), "corrupted");
    expect(install().stderr.toString()).toContain("checksum mismatch");
    expect(await readFile(installed, "utf8")).toBe("previous release");
    await Bun.write(join(directory, archive), verified);
    expect(install().exitCode).toBe(0);
    expect(await readFile(installed, "utf8")).toBe("new release");
    expect(await readFile(join(home, ".local/bin/cbun"), "utf8")).toContain('$HOME/Applications/' + launcher);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
