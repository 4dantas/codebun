import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import {
  basename,
  dirname,
  join,
  resolve,
} from "node:path";
import { within } from "../../../../src/adapters/workspace/load";
import { coreLocale } from "../../../../src/i18n/core";

const pt = {
  outside:
    "Escolha arquivos e destino dentro das pastas disponíveis do workspace.",
  recursive: "Uma pasta não pode ser copiada para dentro de si mesma.",
  exists: "O destino já existe. Nenhum item existente foi substituído.",
  symlink:
    "Não é possível copiar links simbólicos. Selecione o arquivo ou pasta original.",
  special: "Somente arquivos regulares e pastas podem ser copiados.",
};
const en: Record<keyof typeof pt, string> = {
  outside: "Choose files and a destination inside available workspace folders.",
  recursive: "A folder cannot be copied inside itself.",
  exists: "The destination already exists. No existing item was replaced.",
  symlink:
    "Symbolic links cannot be copied. Select the original file or folder.",
  special: "Only regular files and folders can be copied.",
};
const messages = { pt, en };
const fail = (key: keyof typeof pt): never => {
  throw new Error(messages[coreLocale()][key]);
};
export async function copyEntry(
  from: string,
  to: string,
  roots: readonly string[],
): Promise<void> {
  const source = resolve(from);
  const target = resolve(to);
  const available = await Promise.all(roots.map((root) => realpath(root)));
  const allowed = (path: string) =>
    available.some((root) => within(path, root));
  const sourceReal = await realpath(source);
  const parentReal = await realpath(dirname(target));
  if (
    !allowed(sourceReal) ||
    !allowed(parentReal) ||
    available.includes(sourceReal)
  )
    fail("outside");
  const targetReal = join(parentReal, basename(target));
  if (within(targetReal, sourceReal)) fail("recursive");
  const exists = await lstat(target).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (exists) fail("exists");

  let created = false;
  const copy = async (input: string, output: string) => {
    const entryStats = await lstat(input);
    if (entryStats.isSymbolicLink()) fail("symlink");
    if (
      !allowed(await realpath(input)) ||
      !allowed(await realpath(dirname(output)))
    )
      fail("outside");
    if (entryStats.isDirectory()) {
      await mkdir(output, { mode: 0o700 });
      if (output === target) created = true;
      for (const childName of await readdir(input))
        await copy(join(input, childName), join(output, childName));
      await chmod(output, entryStats.mode & 0o777);
    } else if (entryStats.isFile()) {
      const reader = await open(
        input,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const writer = await open(output, "wx", entryStats.mode);
        if (output === target) created = true;
        try {
          const chunk = Buffer.alloc(64 * 1024);
          for (;;) {
            const { bytesRead } = await reader.read(
              chunk,
              0,
              chunk.length,
              null,
            );
            if (!bytesRead) break;
            let at = 0;
            while (at < bytesRead)
              at += (await writer.write(chunk, at, bytesRead - at))
                .bytesWritten;
          }
        } finally {
          await writer.close();
        }
      } finally {
        await reader.close();
      }
    } else fail("special");
  };
  try {
    await copy(source, target);
  } catch (error) {
    if (created) await rm(target, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("exists");
    throw error;
  }
}
