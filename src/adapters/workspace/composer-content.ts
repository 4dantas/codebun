import { t, variants } from "../../i18n/core";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import type { Attachment } from "../../domain/types";
import { git } from "../process/process";
export type { Attachment };

function localPath(inputPath: string, workingDirectory: string) {
  const path = inputPath.trim().replace(/^(['"])(.*)\1$/, "$2");
  if (path.startsWith("file://")) return fileURLToPath(path);
  return resolve(workingDirectory, path.startsWith("~/") ? homedir() + path.slice(1) : path);
}

export function pathTokens(text: string): string[] {
  const tokens: string[] = [];
  let token = "",
    quote = "",
    escaped = false;
  for (const char of text.trim()) {
    if (escaped) {
      token += char;
      escaped = false;
    } else if (char === "\\" && quote !== "'") escaped = true;
    else if (quote) {
      if (char === quote) quote = "";
      else token += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (/\s/.test(char)) {
      if (token) {
        tokens.push(token);
        token = "";
      }
    } else token += char;
  }
  if (escaped || quote) return [];
  if (token) tokens.push(token);
  return tokens;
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

const workspaceFileLimit = 20_000;

export async function workspaceFiles(cwd: string, limit = workspaceFileLimit) {
  try {
    const listing = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
    return parseGitPaths(listing).slice(0, limit);
  } catch {}
  return walkWorkspacePaths(cwd, { limit });
}

export async function workspaceMentionPaths(cwd: string) {
  const ignoredListing = await git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
    .catch(() => undefined);
  const ignoredPaths = ignoredListing ? new Set(parseGitPaths(ignoredListing)) : undefined;
  return walkWorkspacePaths(cwd, { includeFolders: true, ignoredPaths });
}

function parseGitPaths(listing: Buffer) {
  return listing.toString().split("\0").filter(Boolean);
}

async function walkWorkspacePaths(
  cwd: string,
  { includeFolders, ignoredPaths, limit = Infinity }: {
    includeFolders?: boolean;
    ignoredPaths?: ReadonlySet<string>;
    limit?: number;
  },
) {
  const paths: string[] = [];
  const pendingDirectories = [""];
  while (pendingDirectories.length && paths.length < limit) {
    const directory = pendingDirectories.pop()!;
    const directoryEntries = await readdir(join(cwd, directory), {
      withFileTypes: true,
    }).catch(() => []);
    for (const entry of directoryEntries) {
      if (paths.length >= limit) break;
      const isDirectory = entry.isDirectory();
      const path = `${directory}${entry.name}${isDirectory ? "/" : ""}`;
      const isIgnored = ignoredPaths
        ? ignoredPaths.has(path)
        : entry.name.startsWith(".") || entry.name === "node_modules";
      if (isIgnored || entry.name === ".git") continue;
      if (isDirectory) pendingDirectories.push(path);
      if (includeFolders || !isDirectory) paths.push(path);
    }
  }
  return paths;
}

export function rankFileSearchPath(path: string, typed: string) {
  const bare = path.endsWith("/") ? path.slice(0, -1) : path;
  const name = bare.slice(bare.lastIndexOf("/") + 1);
  if (name.startsWith(typed)) return 0;
  if (name.includes(typed)) return 1;
  if (path.includes(typed)) return 2;
}

export const fileSearchResultLimit = 50;

export function searchFiles(
  files: readonly string[],
  query: string,
  limit = fileSearchResultLimit,
) {
  const typed = query.trim().toLowerCase();
  const ranked: [number, string][] = [];
  for (const file of files) {
    const rank = rankFileSearchPath(file.toLowerCase(), typed);
    if (rank !== undefined) ranked.push([rank, file]);
  }
  return ranked
    .sort((a, b) => a[0] - b[0] || a[1].length - b[1].length)
    .slice(0, limit)
    .map(([, file]) => file);
}
