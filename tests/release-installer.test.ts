import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const installer = join(import.meta.dir, "../install.sh");
const onMac = process.platform === "darwin";
const supported = onMac ? process.arch === "arm64" : process.platform === "linux" && process.arch === "x64";
const packageName = onMac ? "CodeBun.app" : "CodeBun";
const archive = onMac ? "CodeBun-macos-arm64.zip" : "CodeBun-linux-x64.tar.gz";
const launcher = onMac ? "Contents/MacOS/CodeBun" : "codebun";
const temporaryHomes: string[] = [];

afterEach(async () => {
  for (const directory of temporaryHomes.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function prepareRelease(incomplete = false) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-release-"));
  temporaryHomes.push(directory);
  const home = join(directory, "Home with spaces");
  const installed = join(home, onMac ? "Applications/CodeBun.app" : ".local/share/codebun/desktop");
  await mkdir(installed, { recursive: true });
  await writeFile(join(installed, "previous"), "working");
  const resources = onMac ? "Contents/Resources/app" : "Resources/app";
  const binaries = [launcher, onMac ? "Contents/MacOS/bun" : "bin/bun", resources + "/native/codebun-ui"];
  for (const executable of binaries) {
    const path = join(directory, packageName, executable);
    await Bun.write(path, "new");
    await chmod(path, 0o755);
  }
  if (!incomplete) await Bun.write(join(directory, packageName, resources, "bun/native.js"), "host");
  const command = onMac
    ? ["ditto", "-c", "-k", "--keepParent", packageName, archive]
    : ["tar", "-czf", archive, packageName];
  expect(Bun.spawnSync(command, { cwd: directory }).exitCode).toBe(0);
  const checksum = createHash("sha256").update(await readFile(join(directory, archive))).digest("hex");
  const manifest = join(directory, "SHA256SUMS");
  await writeFile(manifest, `${checksum}  ${archive}\n`);
  if (!onMac) {
    const cli = "cb-linux-x64";
    const cliContents = "verified CLI";
    await writeFile(join(directory, cli), cliContents);
    const digest = createHash("sha256").update(cliContents).digest("hex");
    await writeFile(manifest, `${digest}  ${cli}\n`, { flag: "a" });
    await writeFile(join(directory, "curl"), '#!/bin/sh\ncase "$2" in file:*) exec /usr/bin/curl "$@" ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  }
  const install = () => Bun.spawnSync(["sh", installer], {
    cwd: directory,
    env: { PATH: directory + ":" + process.env.PATH, HOME: home, CODEBUN_RELEASE_URL: pathToFileURL(directory).href },
  });
  return { install, home, installed, manifest, directory };
}

test.skipIf(!supported)("a verified release replaces the desktop and installs its launcher", async () => {
  const { install, home, installed } = await prepareRelease();
  const execution = install();
  expect(execution.exitCode, execution.stderr.toString()).toBe(0);
  expect(await readFile(join(installed, launcher), "utf8")).toBe("new");
  expect(await Bun.file(join(home, ".local/bin/cbun")).exists()).toBe(true);
  if (!onMac) {
    expect(await readFile(join(home, ".local/bin/cb"), "utf8")).toBe("verified CLI");
    expect(await readFile(join(home, ".local/share/applications/codebun.desktop"), "utf8")).toContain(installed);
  }
});

test.skipIf(!supported)("a checksum mismatch preserves the previous installation", async () => {
  const { install, installed, manifest } = await prepareRelease();
  await writeFile(manifest, `${"0".repeat(64)}  ${archive}\n`);
  expect(install().exitCode).not.toBe(0);
  expect(await readFile(join(installed, "previous"), "utf8")).toBe("working");
});

test.skipIf(!supported)("a valid archive missing its host preserves the previous installation", async () => {
  const { install, installed } = await prepareRelease(true);
  expect(install().exitCode).not.toBe(0);
  expect(await readFile(join(installed, "previous"), "utf8")).toBe("working");
});

test.skipIf(!supported)("a launcher installation failure restores the previous desktop", async () => {
  const { install, directory, installed } = await prepareRelease();
  await writeFile(join(directory, "ln"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect(install().exitCode).not.toBe(0);
  expect(await readFile(join(installed, "previous"), "utf8")).toBe("working");
});

test.skipIf(!supported || onMac)("a corrupted CLI preserves the previous desktop and CLI", async () => {
  const { install, home, installed, directory } = await prepareRelease();
  const cli = join(home, ".local/bin/cb");
  await Bun.write(cli, "previous CLI");
  await writeFile(join(directory, "cb-linux-x64"), "corrupt");
  expect(install().stderr.toString()).toContain("checksum mismatch for cb-linux-x64");
  expect(await readFile(cli, "utf8")).toBe("previous CLI");
  expect(await readFile(join(installed, "previous"), "utf8")).toBe("working");
});
