import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import {
  fileMode,
  isZeroBlock,
  readEntryHeader,
  tarBlockBytes,
  type TarEntryRules,
} from "./tar-format";
import { TarReader } from "./tar-reader";

export interface BundleExtraction {
  archive: string;
  destination: string;
  root: string | undefined;
  signal: AbortSignal;
  maxBytes?: number;
  maxEntries?: number;
}

async function writeFileContent(
  reader: TarReader,
  path: string,
  { mode, size }: { mode: number; size: number },
) {
  const file = await open(path, "wx", mode);
  try {
    let remaining = size;
    while (remaining) {
      const chunk = await reader.take(Math.min(remaining, 64 * 1024));
      await file.writeFile(chunk);
      remaining -= chunk.length;
    }
  } finally {
    await file.close();
  }
  if (size % tarBlockBytes)
    await reader.take(tarBlockBytes - (size % tarBlockBytes));
}

async function extractEntry(
  reader: TarReader,
  header: Buffer,
  { destination, ...rules }: TarEntryRules & { destination: string },
) {
  const { relativeParts, size, isDirectory } = readEntryHeader(header, rules);
  const path = join(destination, ...relativeParts);
  if (isDirectory) {
    await mkdir(path, { recursive: true, mode: 0o755 });
    return;
  }
  await mkdir(join(path, ".."), { recursive: true });
  await writeFileContent(reader, path, { mode: fileMode(header), size });
}

async function assertTerminator(reader: TarReader) {
  if (!isZeroBlock(await reader.take(tarBlockBytes)))
    throw new Error("Invalid tar terminator");
  await reader.assertOnlyPaddingRemains();
}

async function extractEntries(
  reader: TarReader,
  { maxEntries, ...target }: TarEntryRules & { destination: string; maxEntries: number },
) {
  let entries = 0;
  for (;;) {
    const header = await reader.take(tarBlockBytes);
    if (isZeroBlock(header)) break;
    if (++entries > maxEntries) throw new Error("Bundle has too many entries");
    await extractEntry(reader, header, target);
  }
  await assertTerminator(reader);
  if (!entries) throw new Error("Empty bundle");
}

export async function extractBundle({
  archive,
  destination,
  root,
  signal,
  maxBytes = 512 * 1024 * 1024,
  maxEntries = 20_000,
}: BundleExtraction) {
  const input = createReadStream(archive, { signal });
  const unzip = createGunzip();
  const abort = () => {
    input.destroy(new Error("Extraction cancelled"));
    unzip.destroy(new Error("Extraction cancelled"));
  };
  input.on("error", (error) => unzip.destroy(error));
  signal.addEventListener("abort", abort, { once: true });
  const stream = input.pipe(unzip);
  const reader = new TarReader(stream[Symbol.asyncIterator](), signal, maxBytes);
  try {
    await extractEntries(reader, { destination, root, maxBytes, maxEntries });
  } finally {
    signal.removeEventListener("abort", abort);
    input.destroy();
    unzip.destroy();
  }
}
