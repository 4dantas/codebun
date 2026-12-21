import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Commands } from "./commands";
import type { Change } from "./shared";

const defaultMarkerLength = 7;

export async function hasConflictMarkers(commands: Commands, change: Change) {
  if (!change.conflict || change.kind) return false;
  const absolutePath = join(await commands.root(), change.path);
  const stat = await lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!stat?.isFile()) return false;
  const attribute = await commands.git(["check-attr", "-z", "conflict-marker-size", "--", change.path]);
  const configured = Number(attribute.split("\0")[2]);
  const length = Number.isSafeInteger(configured) && configured > 0 && configured <= stat.size
    ? configured : defaultMarkerLength;
  const markers = ["<", "|", "=", ">"].map((symbol) => symbol.repeat(length));
  const input = createReadStream(absolutePath);
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (markers.some((marker) => line === marker || line.startsWith(`${marker} `))) return true;
    }
    return false;
  } finally {
    input.destroy();
  }
}
