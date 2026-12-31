import { t, variants } from "../../i18n/core";
import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import type { Attachment } from "../../domain/types";
import { pathTokens } from "./path-tokens";
export type { Attachment };
export { pathTokens } from "./path-tokens";
export {
  fileSearchResultLimit,
  rankFileSearchPath,
  searchFiles,
  workspaceFiles,
  workspaceMentionPaths,
} from "./workspace-paths";

function localPath(inputPath: string, workingDirectory: string) {
  const path = inputPath.trim().replace(/^(['"])(.*)\1$/, "$2");
  if (path.startsWith("file://")) return fileURLToPath(path);
  return resolve(workingDirectory, path.startsWith("~/") ? homedir() + path.slice(1) : path);
}

export async function fileAttachment(
  path: string,
  cwd: string,
): Promise<Attachment> {
  const absolute = await realpath(localPath(path, cwd));
  const fileStat = await stat(absolute);
  if (!fileStat.isFile() && !fileStat.isDirectory())
    throw new Error(t("composer.chooseFile"));
  await access(absolute, constants.R_OK);
  return {
    id: crypto.randomUUID(),
    kind: "file",
    name: basename(absolute) + (fileStat.isDirectory() ? "/" : ""),
    path: absolute,
  };
}

export async function pastedFiles(text: string, cwd: string) {
  try {
    return [await fileAttachment(text, cwd)];
  } catch {}
  const paths = pathTokens(text);
  if (!paths.length) throw new Error(t("composer.invalidPath"));
  return Promise.all(paths.map((path) => fileAttachment(path, cwd)));
}

export function splitReferences(text: string) {
  const headers = [...variants("composer.references"), "Referenced files:", "Arquivos referenciados:"];
  const { referencesHeader, block } = headers
    .map((header) => {
      const referencesHeader = `${header}\n`;
      const at = text.lastIndexOf(`\n\n${referencesHeader}`);
      return {
        referencesHeader,
        block: at < 0 && text.startsWith(referencesHeader) ? 0 : at,
      };
    })
    .sort((a, b) => b.block - a.block)[0]!;
  if (block < 0) return { text, files: [] as string[] };
  const files: string[] = [];
  for (const line of text
    .slice(block)
    .replace(/^\n*/, "")
    .slice(referencesHeader.length)
    .split("\n")) {
    try {
      const entry = line.replace(/^- /, "");
      const path = line.startsWith("- ") && !entry.startsWith('"') ? entry : JSON.parse(entry);
      if (typeof path !== "string" || !path) return { text, files: [] };
      files.push(path);
    } catch {
      return { text, files: [] };
    }
  }
  return { text: text.slice(0, block), files };
}

export function composeMessage(text: string, attachments: Attachment[]) {
  const parts = [text.trim()];
  for (const attachment of attachments)
    if (attachment.kind === "text") parts.push(attachment.text);
  const files = attachments.filter((attachment) => attachment.kind === "file");
  if (files.length)
    parts.push(
      t("composer.references") +
        "\n" +
        files.map((attachment) => `- ${JSON.stringify(attachment.path)}`).join("\n"),
    );
  return parts.filter(Boolean).join("\n\n");
}
