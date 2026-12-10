import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readClipboard } from "../src/adapters/process/clipboard";

async function fakeClipboard() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-clipboard-"));
  const bin = join(directory, "bin");
  await mkdir(bin);
  const copied = join(directory, "copiado com espaço.txt");
  await writeFile(copied, "conteúdo");
  await writeFile(
    join(bin, "wl-paste"),
    `#!/bin/sh
case "$CLIP_MODE" in
  image) types="image/png
text/html" ;;
  files) types="text/uri-list" ;;
  *) types="text/plain;charset=utf-8" ;;
esac
if [ "$1" = "--list-types" ]; then printf '%s\\n' "$types"; exit 0; fi
case "$3" in
  image/png) printf 'PNGDATA' ;;
  text/uri-list) printf 'file://%s\\r\\n' "$(printf '%s' "$CLIP_FILE" | sed 's/ /%20/g')" ;;
  *) printf 'olá do clipboard' ;;
esac
`,
  );
  await chmod(join(bin, "wl-paste"), 0o755);
  const saved = { ...process.env };
  Object.assign(process.env, {
    PATH: `${bin}:${saved.PATH}`,
    WAYLAND_DISPLAY: "wayland-test",
    CODEBUN_STATE_DIR: join(directory, "state"),
    CLIP_FILE: copied,
  });
  return {
    copied,
    state: join(directory, "state"),
    bin,
    async restore() {
      for (const key of [
        "PATH",
        "WAYLAND_DISPLAY",
        "CODEBUN_STATE_DIR",
        "CLIP_FILE",
        "CLIP_MODE",
      ])
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("clipboard images become private files, copied files keep their paths, text stays text", async () => {
  const clip = await fakeClipboard();
  try {
    process.env.CLIP_MODE = "image";
    const image = await readClipboard();
    expect("attachments" in image).toBe(true);
    const [file] = (image as { attachments: { kind: string; path: string }[] })
      .attachments;
    expect(file!.path.startsWith(join(clip.state, "clipboard"))).toBe(true);
    expect(file!.path).toEndWith(".png");
    expect(await readFile(file!.path, "utf8")).toBe("PNGDATA");
    process.env.CLIP_MODE = "files";
    expect(await readClipboard()).toMatchObject({
      attachments: [
        { kind: "file", path: clip.copied, name: "copiado com espaço.txt" },
      ],
    });
    process.env.CLIP_MODE = "text";
    expect(await readClipboard()).toEqual({ text: "olá do clipboard" });
    process.env.PATH = clip.bin.replace(/bin$/, "empty");
    await expect(readClipboard({ DISPLAY: ":0" })).rejects.toThrow(
      "Instale xclip",
    );
    await expect(readClipboard({})).rejects.toThrow("indisponível");
  } finally {
    await clip.restore();
  }
});
