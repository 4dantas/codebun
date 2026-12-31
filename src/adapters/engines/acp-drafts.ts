import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextFormat } from "../../domain/workspace-files";

export function uiStateDirectory(env = process.env) {
  const variable = (name: string) => env[name] || undefined;
  return (
    variable("CODEBUN_UI_STATE_DIR") ??
    join(
      variable("XDG_STATE_HOME") ??
        (variable("HOME") ? join(env.HOME!, ".local/state") : tmpdir()),
      "codebun/ui",
    )
  );
}

export function fnv1a64(bytes: Uint8Array) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes)
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}

export function stateFileName(key: string) {
  const bytes = new TextEncoder().encode(key);
  let name = "";
  for (const byte of bytes)
    name +=
      /[A-Za-z0-9.-]/.test(String.fromCharCode(byte)) && byte < 128
        ? String.fromCharCode(byte)
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  if (name.length > 238) name = `${name.slice(0, 238 - 18)}~${fnv1a64(bytes)}`;
  return `${name}.json`;
}

interface Draft {
  schema: number;
  path: string;
  text: string;
  base: { text: string; mtimeMs: number; format?: TextFormat | null };
}

export async function unsavedText(
  path: string,
  mtimeMs: number,
  dir = uiStateDirectory(),
) {
  const draftJson = await readFile(
    join(dir, stateFileName(`codebun.files.draft.v1:${path}`)),
    "utf8",
  ).catch(() => undefined);
  if (!draftJson) return;
  try {
    const draft = JSON.parse(draftJson) as Draft;
    if (
      draft.schema === 1 &&
      draft.path === path &&
      draft.base?.mtimeMs === mtimeMs &&
      typeof draft.text === "string"
    ) {
      return draft.base.format == null && draft.base.text?.startsWith("\uFEFF")
        ? draft.text.replace("\uFEFF", "")
        : draft.text;
    }
  } catch {}
}
