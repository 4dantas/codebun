const TAR_BLOCK_BYTES = 512;
const TAR_NAME_BYTES = 100;
const TAR_PREFIX_BYTES = 155;
const TAR_NUMBER_DIGITS = 11;
const TAR_CHECKSUM_DIGITS = 6;
const TAR_OFFSETS = {
  mode: 100,
  owner: 108,
  group: 116,
  size: 124,
  modified: 136,
  checksum: 148,
  kind: 156,
  format: 257,
  version: 263,
  prefix: 345,
};
const TAR_CHECKSUM_BYTES = 8;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 12_000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type TarPath = { name: string; prefix?: string };

function splitTarPath(path: string): TarPath | undefined {
  if (path.includes("\\") || path.includes("\0") ||
      path.split("/").some((part) => !part || part === "." || part === ".."))
    throw new Error(`Invalid Autopiloto import path: ${path}`);
  if (Buffer.byteLength(path) <= TAR_NAME_BYTES) return { name: path };
  for (let separator = path.lastIndexOf("/"); separator > 0; separator = path.lastIndexOf("/", separator - 1)) {
    const name = path.slice(separator + 1);
    const prefix = path.slice(0, separator);
    if (Buffer.byteLength(name) <= TAR_NAME_BYTES && Buffer.byteLength(prefix) <= TAR_PREFIX_BYTES)
      return { name, prefix };
  }
}

function createTarHeader(path: TarPath, length: number, kind: "0" | "x") {
  const header = Buffer.alloc(TAR_BLOCK_BYTES);
  header.write(path.name, 0, TAR_NAME_BYTES);
  header.write("0000644", TAR_OFFSETS.mode);
  header.write("0000000", TAR_OFFSETS.owner);
  header.write("0000000", TAR_OFFSETS.group);
  header.write(length.toString(8).padStart(TAR_NUMBER_DIGITS, "0"), TAR_OFFSETS.size);
  header.write("00000000000", TAR_OFFSETS.modified);
  header.fill(32, TAR_OFFSETS.checksum, TAR_OFFSETS.checksum + TAR_CHECKSUM_BYTES);
  header.write(kind, TAR_OFFSETS.kind);
  header.write("ustar\0", TAR_OFFSETS.format);
  header.write("00", TAR_OFFSETS.version);
  if (path.prefix) header.write(path.prefix, TAR_OFFSETS.prefix, TAR_PREFIX_BYTES);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(TAR_CHECKSUM_DIGITS, "0")}\0 `, TAR_OFFSETS.checksum);
  return header;
}

function createPaxPath(path: string) {
  const record = ` path=${path}\n`;
  const recordBytes = Buffer.byteLength(record);
  let length = recordBytes + 1;
  while (length !== recordBytes + String(length).length) length = recordBytes + String(length).length;
  return Buffer.from(`${length}${record}`);
}

function createTarEntry(path: string, contents: Buffer) {
  const splitPath = splitTarPath(path);
  if (splitPath) return createTarRecord(splitPath, contents, "0");
  return [
    ...createTarRecord({ name: "PaxHeader" }, createPaxPath(path), "x"),
    ...createTarRecord({ name: "PaxFile" }, contents, "0"),
  ];
}

function createTarRecord(path: TarPath, contents: Buffer, kind: "0" | "x") {
  const padding = (TAR_BLOCK_BYTES - contents.length % TAR_BLOCK_BYTES) % TAR_BLOCK_BYTES;
  return [createTarHeader(path, contents.length, kind), contents, Buffer.alloc(padding)];
}

function decodeImportFile(path: string, encoded: string) {
  if (encoded.length > Math.ceil(MAX_ARCHIVE_BYTES / 3) * 4 || encoded.length % 4 !== 0 || !BASE64.test(encoded))
    throw new Error(`Invalid or too large Autopiloto import file: ${path}`);
  const contents = Buffer.from(encoded, "base64");
  if (Math.ceil(contents.length / 3) * 4 !== encoded.length ||
      (encoded.endsWith("==") ? contents.length % 3 !== 1 :
        encoded.endsWith("=") ? contents.length % 3 !== 2 : contents.length % 3 !== 0))
    throw new Error(`Invalid Autopiloto import file: ${path}`);
  return contents;
}

export function createImportArchive(files: Record<string, string>) {
  const entries = Object.entries(files);
  if (entries.length > MAX_FILES) throw new Error("Too many Autopiloto import files");
  const chunks: Buffer[] = [];
  let archiveBytes = TAR_BLOCK_BYTES * 2;
  for (const [path, encoded] of entries) {
    const entry = createTarEntry(path, decodeImportFile(path, encoded));
    archiveBytes += entry.reduce((total, chunk) => total + chunk.length, 0);
    if (archiveBytes > MAX_ARCHIVE_BYTES) throw new Error("Autopiloto import is too large");
    chunks.push(...entry);
  }
  chunks.push(Buffer.alloc(TAR_BLOCK_BYTES * 2));
  return Buffer.concat(chunks, archiveBytes);
}
