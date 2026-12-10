import { stat } from "node:fs/promises";

export async function executableFingerprint(path: string) {
  const file = await stat(path, { bigint: true }).catch(() => undefined);
  if (!file?.isFile() || !(file.mode & 0o111n)) return;
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}:${file.mode}`;
}
