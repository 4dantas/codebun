import { join } from "node:path";

const root = join(import.meta.dir, "..");
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

export function assertSemanticVersion(version: string) {
  if (!SEMVER.test(version)) throw new Error(`Not a semantic version: ${version}`);
}

interface VersionedFile {
  path: string;
  pattern: RegExp;
}

const cargoVersion = /^(name = "codebun-ui"\r?\nversion = ")([^"]+)(")/m;

export const versionedFiles: VersionedFile[] = [
  { path: "package.json", pattern: /^(  "version": ")([^"]+)(")/m },
  { path: "desktop/package.json", pattern: /^(  "version": ")([^"]+)(")/m },
  { path: "src/domain/version.ts", pattern: /^(export const CODEBUN_VERSION = ")([^"]+)(")/m },
  { path: "desktop/native/Cargo.toml", pattern: cargoVersion },
  { path: "desktop/native/Cargo.lock", pattern: cargoVersion },
];

export async function readVersions(projectRoot = root) {
  return Promise.all(
    versionedFiles.map(async ({ path, pattern }) => {
      const contents = await Bun.file(join(projectRoot, path)).text();
      return { path, version: contents.match(pattern)?.[2] };
    }),
  );
}

export async function writeVersion(version: string, projectRoot = root) {
  assertSemanticVersion(version);
  const updatedFiles = await Promise.all(
    versionedFiles.map(async ({ path, pattern }) => {
      const file = join(projectRoot, path);
      const contents = await Bun.file(file).text();
      if (!pattern.test(contents)) throw new Error(`No version found in ${path}`);
      return { file, contents: contents.replace(pattern, `$1${version}$3`) };
    }),
  );
  for (const { file, contents } of updatedFiles) await Bun.write(file, contents);
}

export async function assertMatchingVersions(expected: string, projectRoot = root) {
  assertSemanticVersion(expected);
  const mismatched = (await readVersions(projectRoot)).filter(({ version }) => version !== expected);
  if (!mismatched.length) return;
  const differences = mismatched.map(({ path, version }) =>
    `${path}: ${version ?? "no version"} (expected ${expected})`,
  );
  throw new Error(differences.join("\n"));
}

if (import.meta.main) {
  const [first, second] = process.argv.slice(2);
  const isCheck = first === "--check";
  const requested = (isCheck ? second : first)?.replace(/^v/, "");
  if (!requested) {
    console.error("Usage: bun scripts/release-version.ts [--check] <version>");
    process.exit(2);
  }
  if (isCheck) {
    await assertMatchingVersions(requested);
    process.exit(0);
  }
  await writeVersion(requested);
  console.log(`Version set to ${requested} in ${versionedFiles.map(({ path }) => path).join(", ")}`);
}
