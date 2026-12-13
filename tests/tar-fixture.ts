import { gzipSync } from "node:zlib";

type TarEntry = { name: string; content?: string; kind?: string };

export function fakeTarGzip(entries: TarEntry[]) {
  const parts: Buffer[] = [];
  for (const { name, content = "", kind = "0" } of entries) {
    const body = Buffer.from(content);
    const tarHeader = Buffer.alloc(512);
    tarHeader.write(name, 0, 100);
    tarHeader.write("0000755\0", 100);
    tarHeader.write("0000000\0", 108);
    tarHeader.write("0000000\0", 116);
    tarHeader.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    tarHeader.write("00000000000\0", 136);
    tarHeader.fill(32, 148, 156);
    tarHeader.write(kind, 156);
    tarHeader.write("ustar\0", 257);
    tarHeader.write("00", 263);
    const sum = tarHeader.reduce((checksum, byte) => checksum + byte, 0);
    tarHeader.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(
      tarHeader,
      body,
      Buffer.alloc((512 - (body.length % 512)) % 512),
    );
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
