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
    "Escolha arquivos e destino dentro das pastas disponíveis do projeto.",
  recursive: "Uma pasta não pode ser copiada para dentro de si mesma.",
  exists: "O destino já existe. Nenhum item existente foi substituído.",
  symlink:
    "Não é possível copiar links simbólicos. Selecione o arquivo ou pasta original.",
  special: "Somente arquivos regulares e pastas podem ser copiados.",
};
const en: Record<keyof typeof pt, string> = {
  outside: "Choose files and a destination inside available project folders.",
  recursive: "A folder cannot be copied inside itself.",
  exists: "The destination already exists. No existing item was replaced.",
  symlink:
    "Symbolic links cannot be copied. Select the original file or folder.",
  special: "Only regular files and folders can be copied.",
};
const es: Record<keyof typeof pt, string> = {
  outside: "Elija archivos y un destino dentro de las carpetas de proyecto disponibles.",
  recursive: "Una carpeta no se puede copiar dentro de sí misma.",
  exists: "El destino ya existe. No se ha reemplazado ningún elemento existente.",
  symlink:
    "Los vínculos simbólicos no se pueden copiar. Seleccione el archivo o carpeta original.",
  special: "Solo se pueden copiar archivos y carpetas normales.",
};
const fr: Record<keyof typeof pt, string> = {
  outside: "Choisissez des fichiers et une destination dans les dossiers de projet disponibles.",
  recursive: "Un dossier ne peut pas être copié à l'intérieur de lui-même.",
  exists: "La destination existe déjà. Aucun élément existant n'a été remplacé.",
  symlink:
    "Les liens symboliques ne peuvent pas être copiés. Sélectionnez le fichier ou le dossier d'origine.",
  special: "Seuls les fichiers et dossiers réguliers peuvent être copiés.",
};
const de: Record<keyof typeof pt, string> = {
  outside: "Wähle Dateien und ein Ziel innerhalb der verfügbaren Projektordner aus.",
  recursive: "Ein Ordner kann nicht in sich selbst kopiert werden.",
  exists: "Das Ziel existiert bereits. Es wurde nichts ersetzt.",
  symlink: "Symbolische Links können nicht kopiert werden. Wähle die ursprüngliche Datei oder den ursprünglichen Ordner aus.",
  special: "Nur reguläre Dateien und Ordner können kopiert werden.",
};
const messages = { pt, en, es, fr, de };
const fail = (key: keyof typeof pt): never => {
  throw new Error(messages[coreLocale()][key]);
};
interface CopyJob {
  target: string;
  allowed: (path: string) => boolean;
  created: boolean;
}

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
  await requireCopyableLocations({ source, target }, available, allowed);
  if (await pathExists(target)) fail("exists");
  const job: CopyJob = { target, allowed, created: false };
  try {
    await copyTree(job, source, target);
  } catch (error) {
    if (job.created) await rm(target, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("exists");
    throw error;
  }
}

async function requireCopyableLocations(
  { source, target }: { source: string; target: string },
  available: string[],
  allowed: CopyJob["allowed"],
) {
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
}

function pathExists(path: string) {
  return lstat(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

async function copyTree(job: CopyJob, input: string, output: string) {
  const entryStats = await lstat(input);
  if (entryStats.isSymbolicLink()) fail("symlink");
  if (
    !job.allowed(await realpath(input)) ||
    !job.allowed(await realpath(dirname(output)))
  )
    fail("outside");
  if (entryStats.isDirectory()) await copyDirectory(job, { input, output, mode: entryStats.mode });
  else if (entryStats.isFile()) await copyFile(job, { input, output, mode: entryStats.mode });
  else fail("special");
}

interface EntryCopy {
  input: string;
  output: string;
  mode: number;
}

async function copyDirectory(job: CopyJob, { input, output, mode }: EntryCopy) {
  await mkdir(output, { mode: 0o700 });
  if (output === job.target) job.created = true;
  for (const childName of await readdir(input))
    await copyTree(job, join(input, childName), join(output, childName));
  await chmod(output, mode & 0o777);
}

async function copyFile(job: CopyJob, { input, output, mode }: EntryCopy) {
  const reader = await open(
    input,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const writer = await open(output, "wx", mode);
    if (output === job.target) job.created = true;
    try {
      await copyContents(reader, writer);
    } finally {
      await writer.close();
    }
  } finally {
    await reader.close();
  }
}

type OpenFile = Awaited<ReturnType<typeof open>>;

async function copyContents(reader: OpenFile, writer: OpenFile) {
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
}
