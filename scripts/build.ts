import { mkdir } from "node:fs/promises";
const requested = process.argv
  .find((argument) => argument.startsWith("--target="))
  ?.split("=")[1];
const supported = [
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-darwin-x64",
  "bun-darwin-arm64",
];
if (requested && !supported.includes(requested))
  throw new Error(`Alvos: ${supported.join(", ")}`);
await mkdir("dist", { recursive: true });
const result = await Bun.build({
  entrypoints: ["src/cli.ts"],
  compile: {
    ...(requested ? { target: requested as Bun.Build.CompileTarget } : {}),
    outfile: requested
      ? `dist/cb-${requested.replace("bun-", "")}`
      : "dist/cb",
  },
  minify: true,
  sourcemap: "none",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exitCode = 1;
}
