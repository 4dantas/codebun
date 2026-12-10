import {
  mkdir,
  copyFile,
  chmod,
  rename,
  rm,
  constants,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
const prefix = resolve(
  process.argv.find((argument) => argument.startsWith("--prefix="))?.slice(9) ||
  join(homedir(), ".local"),
);
const destination = join(prefix, "bin/cb");
const binary = join(prefix, "bin/codebun-cli");
if (!(await Bun.file("dist/cb").exists()))
  throw new Error("Execute bun run build antes de instalar.");
await mkdir(join(prefix, "bin"), { recursive: true });
const staged = `${destination}.${randomUUID()}.tmp`;
const launcher = `${staged}.launcher`;
try {
  await copyFile("dist/cb", staged, constants.COPYFILE_EXCL);
  await chmod(staged, 0o755);
  const previous = (await Bun.file(binary).exists()) ? binary : destination;
  if (await Bun.file(previous).exists())
    await copyFile(previous, destination + ".previous");
  await Bun.write(launcher, `#!/bin/bash\nexec -a codebun-cli '${binary.replaceAll("'", "'\\''")}' "$@"\n`);
  await chmod(launcher, 0o755);
  await rename(staged, binary);
  await rename(launcher, destination);
} finally {
  await rm(staged, { force: true });
  await rm(launcher, { force: true });
}
console.log(`CodeBun instalado em ${destination}`);
if (!process.env.PATH?.split(":").includes(join(prefix, "bin")))
  console.log(`Inclua ${join(prefix, "bin")} no PATH do seu shell.`);
