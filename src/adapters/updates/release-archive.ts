import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { createGunzip } from "node:zlib";

const tarBlockBytes = 512;

export async function extractBundle(
  archive: string,
  destination: string,
  root: string | undefined,
  signal: AbortSignal,
  maxBytes = 512 * 1024 * 1024,
  maxEntries = 20_000,
) {
  const input = createReadStream(archive, { signal });
  const unzip = createGunzip();
  const abort = () => {
    input.destroy(new Error("Extraction cancelled"));
    unzip.destroy(new Error("Extraction cancelled"));
  };
  input.on("error", (error) => unzip.destroy(error));
  signal.addEventListener("abort", abort, { once: true });
  const stream = input.pipe(unzip);
  const iterator = stream[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let expanded = 0;
  let entries = 0;
  let ended = false;
  const next = async () => {
    signal.throwIfAborted();
    const result = await iterator.next();
    signal.throwIfAborted();
    if (result.done) return false;
    const chunk = Buffer.from(result.value);
    expanded += chunk.length;
    if (expanded > maxBytes)
      throw new Error("Expanded bundle exceeds its size limit");
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    return true;
  };
  const take = async (size: number) => {
    while (pending.length < size) {
      if (!(await next())) throw new Error("Truncated tar archive");
    }
    const value = pending.subarray(0, size);
    pending = pending.subarray(size);
    return value;
  };
  const text = (header: Buffer, from: number, size: number) =>
    header
      .subarray(from, from + size)
      .toString("utf8")
      .split("\0", 1)[0]!;
  const octal = (header: Buffer, from: number, size: number) => {
    const digits = text(header, from, size).trim();
    if (!/^[0-7]+$/.test(digits)) throw new Error("Invalid tar numeric field");
    const value = Number.parseInt(digits, 8);
    if (!Number.isSafeInteger(value)) throw new Error("Invalid tar size");
    return value;
  };
  try {
    while (!ended) {
      const header = await take(tarBlockBytes);
      if (header.every((byte) => byte === 0)) {
        if (!(await take(tarBlockBytes)).every((byte) => byte === 0))
          throw new Error("Invalid tar terminator");
        do {
          if (pending.some((byte) => byte !== 0))
            throw new Error("Data after tar terminator");
          pending = Buffer.alloc(0);
        } while (await next());
        ended = true;
        continue;
      }
      if (++entries > maxEntries)
        throw new Error("Bundle has too many entries");
      const checksum = octal(header, 148, 8);
      const actual = header.reduce(
        (sum, byte, position) =>
          sum + (position >= 148 && position < 156 ? 32 : byte),
        0,
      );
      if (checksum !== actual) throw new Error("Invalid tar header checksum");
      const prefix = text(header, 345, 155);
      const name = (prefix ? `${prefix}/` : "") + text(header, 0, 100);
      const parts = name.replace(/\/$/, "").split("/");
      if (
        (root !== undefined && parts[0] !== root) ||
        parts.some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            /[\\\x00-\x1f:]/.test(part),
        )
      )
        throw new Error("Unsafe bundle path");
      const size = octal(header, 124, 12);
      if (size > maxBytes)
        throw new Error("Bundle entry exceeds its size limit");
      const kind = header[156];
      if (kind !== 0 && kind !== 48 && kind !== 53)
        throw new Error(
          "Unsupported tar entry (links and extensions are not accepted)",
        );
      if (root !== undefined && parts.length === 1 && kind !== 53)
        throw new Error("Invalid bundle root");
      const path = join(destination, ...(root === undefined ? parts : parts.slice(1)));
      if (kind === 53) {
        if (size) throw new Error("Invalid tar directory size");
        await mkdir(path, { recursive: true, mode: 0o755 });
        continue;
      }
      await mkdir(join(path, ".."), { recursive: true });
      const mode = octal(header, 100, 8) & 0o111 ? 0o755 : 0o644;
      const file = await open(path, "wx", mode);
      try {
        let remaining = size;
        while (remaining) {
          const chunk = await take(Math.min(remaining, 64 * 1024));
          await file.writeFile(chunk);
          remaining -= chunk.length;
        }
      } finally {
        await file.close();
      }
      if (size % 512) await take(512 - (size % 512));
    }
    if (!entries) throw new Error("Empty bundle");
  } finally {
    signal.removeEventListener("abort", abort);
    input.destroy();
    unzip.destroy();
  }
}
