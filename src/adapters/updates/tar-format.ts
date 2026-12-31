export const tarBlockBytes = 512;

const directoryKind = 53;
const supportedKinds = [0, 48, directoryKind];

const text = (header: Buffer, from: number, size: number) =>
  header
    .subarray(from, from + size)
    .toString("utf8")
    .split("\0", 1)[0]!;

function octal(header: Buffer, from: number, size: number) {
  const digits = text(header, from, size).trim();
  if (!/^[0-7]+$/.test(digits)) throw new Error("Invalid tar numeric field");
  const value = Number.parseInt(digits, 8);
  if (!Number.isSafeInteger(value)) throw new Error("Invalid tar size");
  return value;
}

export const isZeroBlock = (block: Buffer) => block.every((byte) => byte === 0);

export const fileMode = (header: Buffer) =>
  octal(header, 100, 8) & 0o111 ? 0o755 : 0o644;

function assertChecksum(header: Buffer) {
  const checksum = octal(header, 148, 8);
  const actual = header.reduce(
    (sum, byte, position) =>
      sum + (position >= 148 && position < 156 ? 32 : byte),
    0,
  );
  if (checksum !== actual) throw new Error("Invalid tar header checksum");
}

const isUnsafePart = (part: string) =>
  !part || part === "." || part === ".." || /[\\\x00-\x1f:]/.test(part);

function entryPathParts(header: Buffer, root: string | undefined) {
  const prefix = text(header, 345, 155);
  const name = (prefix ? `${prefix}/` : "") + text(header, 0, 100);
  const parts = name.replace(/\/$/, "").split("/");
  const isOutsideRoot = root !== undefined && parts[0] !== root;
  if (isOutsideRoot || parts.some(isUnsafePart))
    throw new Error("Unsafe bundle path");
  return parts;
}

export interface TarEntryRules {
  root: string | undefined;
  maxBytes: number;
}

export function readEntryHeader(
  header: Buffer,
  { root, maxBytes }: TarEntryRules,
) {
  assertChecksum(header);
  const parts = entryPathParts(header, root);
  const size = octal(header, 124, 12);
  if (size > maxBytes) throw new Error("Bundle entry exceeds its size limit");
  const kind = header[156]!;
  if (!supportedKinds.includes(kind))
    throw new Error(
      "Unsupported tar entry (links and extensions are not accepted)",
    );
  const isDirectory = kind === directoryKind;
  if (root !== undefined && parts.length === 1 && !isDirectory)
    throw new Error("Invalid bundle root");
  if (isDirectory && size) throw new Error("Invalid tar directory size");
  return {
    relativeParts: root === undefined ? parts : parts.slice(1),
    size,
    isDirectory,
  };
}
