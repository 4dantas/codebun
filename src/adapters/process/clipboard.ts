import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Attachment } from "../../domain/types";
import { t } from "../../i18n/core";
import { stateDirectory } from "../storage/store";
import { fileAttachment } from "../workspace/composer-content";
import { run } from "./process";

const tools = {
  wayland: {
    package: "wl-clipboard",
    list: ["wl-paste", "--list-types"],
    read: (type: string) => ["wl-paste", "--no-newline", "--type", type],
  },
  x11: {
    package: "xclip",
    list: ["xclip", "-selection", "clipboard", "-t", "TARGETS", "-o"],
    read: (type: string) => [
      "xclip",
      "-selection",
      "clipboard",
      "-t",
      type,
      "-o",
    ],
  },
};
const imageTypes: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

async function readClipboardBytes([name, ...argumentsList]: string[]) {
  const executable = Bun.which(name!, { PATH: process.env.PATH ?? "" });
  if (!executable)
    throw Object.assign(new Error(t("clipboard.notFound", { name: name! })), {
      code: "ENOENT",
    });
  const result = await run([executable, ...argumentsList], {
    timeoutMs: 4000,
    maxOutput: 64 * 1024 * 1024,
  });
  if (result.code || result.truncated) throw new Error(t("clipboard.empty"));
  return new Uint8Array(result.stdout);
}

export type ClipboardContent = { attachments: Attachment[] } | { text: string };

export async function saveClipboardFile(bytes: Uint8Array, hint: string) {
  const directory = join(stateDirectory(), "clipboard");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = hint
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .split(/[\\/]/)
    .pop()!
    .trim()
    .slice(-60);
  const extension = /\.[A-Za-z0-9]{1,8}$/.exec(base)?.[0] ?? "";
  const stem = base.slice(0, base.length - extension.length);
  const hasUsableFilename = /[^.\s]/.test(stem);
  const stamped = hasUsableFilename
    ? `${stem}-${stamp}${extension}`
    : `colado-${stamp}${extension || ".bin"}`;
  const write = async (name: string) => {
    const path = join(directory, name);
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    return path;
  };
  const path = await (hasUsableFilename
    ? write(base).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
        return write(stamped);
      })
    : write(stamped));
  return fileAttachment(path, directory);
}

export async function readClipboard(
  env: Record<string, string | undefined> = process.env,
): Promise<ClipboardContent> {
  const tool = env.WAYLAND_DISPLAY
    ? tools.wayland
    : env.DISPLAY
      ? tools.x11
      : undefined;
  if (!tool) throw new Error(t("clipboard.unavailable"));
  let types: string[];
  try {
    types = new TextDecoder()
      .decode(await readClipboardBytes(tool.list))
      .split("\n")
      .map((type) => type.trim())
      .filter(Boolean);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(t("clipboard.install", { package: tool.package }));
    throw error;
  }
  const image = types.find((type) => imageTypes[type]);
  if (image)
    return {
      attachments: [
        await saveClipboardFile(
          await readClipboardBytes(tool.read(image)),
          `.${imageTypes[image]}`,
        ),
      ],
    };
  const fileAttachments = await readClipboardFileList(tool, types);
  if (fileAttachments) return fileAttachments;
  const text = ["text/plain;charset=utf-8", "UTF8_STRING", "text/plain"].find(
    (type) => types.includes(type),
  );
  if (!text) throw new Error(t("clipboard.nothing"));
  return {
    text: new TextDecoder().decode(await readClipboardBytes(tool.read(text))),
  };
}

async function readClipboardFileList(
  tool: (typeof tools)[keyof typeof tools],
  clipboardTypes: string[],
): Promise<ClipboardContent | undefined> {
  const uriListType = ["text/uri-list", "x-special/gnome-copied-files"].find(
    (type) => clipboardTypes.includes(type),
  );
  if (uriListType) {
    const paths = new TextDecoder()
      .decode(await readClipboardBytes(tool.read(uriListType)))
      .split(/\r?\n/)
      .filter((line) => line.startsWith("file://"))
      .map((line) => fileURLToPath(line.trim()));
    if (paths.length)
      return {
        attachments: await Promise.all(
          paths.map((path) => fileAttachment(path, "/")),
        ),
      };
  }
}
