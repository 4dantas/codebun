import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { t } from "../../../../src/i18n/core";

export const maxProjectBytes = 16 * 1024 * 1024;

export const maxProjectFiles = 12000;

export const attachmentsFolder = ".codebun-attachments";

export const protectedName =
  /^(?:\.git|\.ssh|\.codex|\.claude|\.docker|\.kube|\.aws|\.gnupg|\.netrc|\.npmrc|\.env(?:\..*)?|id_(?:rsa|ecdsa|ed25519)|credentials(?:\..*)?|.*\.(?:pem|key|pfx|p12))$/i;

export function isProjectFile(path: string) {
  return (
    path.length > 0 &&
    path !== "__proto__" &&
    !/[\\:\x00-\x1f]/.test(path) &&
    path.split("/").every(isProjectPathPart)
  );
}

function isProjectPathPart(part: string) {
  const isNavigation = part === "." || part === "..";
  return !!part && !isNavigation && !protectedName.test(part);
}

export function isReservedForAttachments(path: string) {
  return path === attachmentsFolder || path.startsWith(attachmentsFolder + "/");
}

export async function readRegularFile(root: string, path: string, limit: number) {
  const absolute = resolve(root, path);
  const metadata = await lstat(absolute).catch((error) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (!metadata || metadata.isDirectory()) return;
  if (!metadata.isFile() || (await realpath(absolute)) !== absolute)
    throw new Error("Invalid project file");
  if (metadata.size > limit) throw new Error(t("execution.projectTooLarge"));
  const descriptor = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    return await descriptor.readFile();
  } finally {
    await descriptor.close();
  }
}

export function measureSnapshot(files: Record<string, string>) {
  const contents = Object.values(files);
  const bytes = contents.reduce(
    (total, encoded) => total + Buffer.byteLength(encoded, "base64"),
    0,
  );
  return {
    bytes: maxProjectBytes - bytes,
    files: maxProjectFiles - contents.length,
  };
}
