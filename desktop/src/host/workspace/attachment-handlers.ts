import { resolve } from "node:path";
import {
  readClipboard,
  saveClipboardFile,
} from "../../../../src/adapters/process/clipboard";
import { fileAttachment } from "../../../../src/adapters/workspace/composer-content";
import { errorMessage, type Attachment } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { documentT } from "../../contracts/document-i18n";
import { documentAttachment, isTextDocument } from "../documents";
import type { FileAccess } from "./file-access";
import type { DocumentHandlers, WorkspaceFilesHost } from "./workspace-host";

export const maxAttachmentBytes = 25 * 1024 * 1024;

type AttachmentHost = Pick<WorkspaceFilesHost, "root" | "locale" | "toast" | "pickFiles" | "openWorkspace">;

async function attachDocumentText(
  host: AttachmentHost,
  attachment: Attachment,
): Promise<Attachment> {
  if (attachment.kind !== "file" || !isTextDocument(attachment.path))
    return attachment;
  try {
    return await documentAttachment(attachment.path);
  } catch (error) {
    host.toast(
      "info",
      documentT(host.locale())("documents.read.fallback", {
        name: attachment.name,
        reason: errorMessage(error),
      }),
    );
    return attachment;
  }
}

function decodeAttachment(base64: unknown) {
  const encoded = typeof base64 === "string" ? base64 : "";
  const bytes =
    encoded.length > maxAttachmentBytes * 1.4
      ? undefined
      : Buffer.from(encoded, "base64");
  if (!bytes || bytes.length > maxAttachmentBytes)
    throw new Error(
      t("host.attachTooLarge", { limit: maxAttachmentBytes >> 20 }),
    );
  if (!bytes.length) throw new Error(t("host.attachEmpty"));
  return bytes;
}

async function pickFiles(host: AttachmentHost, access: FileAccess, canOpenWorkspace: boolean) {
  const paths = (await host.pickFiles()).map((path) => resolve(path));
  const workspaceManifest =
    canOpenWorkspace && paths.find((path) => path.endsWith(".code-workspace"));
  if (workspaceManifest) await host.openWorkspace(workspaceManifest);
  const files = workspaceManifest
    ? paths.filter((path) => !path.endsWith(".code-workspace"))
    : paths;
  access.grantFileAccess(files);
  return files;
}

async function readClipboardAttachments(host: AttachmentHost, access: FileAccess) {
  const content = await readClipboard();
  if (!("attachments" in content)) return content;
  access.grantFileAccess(
    content.attachments.flatMap((attachment) =>
      attachment.kind === "file" ? [attachment.path] : [],
    ),
  );
  return {
    attachments: await Promise.all(
      content.attachments.map((attachment) =>
        attachDocumentText(host, attachment),
      ),
    ),
  };
}

export function attachmentHandlers(host: AttachmentHost, access: FileAccess) {
  return {
    filePick: (selectionOptions) => pickFiles(host, access, selectionOptions?.openWorkspace === true),
    fileAttach: ({ paths }) =>
      Promise.all(
        paths.map(async (path) => {
          const attachment = await fileAttachment(path, host.root());
          if ("path" in attachment) access.grantFileAccess([attachment.path]);
          return attachDocumentText(host, attachment);
        }),
      ),

    attachBytes: async ({ name, base64 }) => {
      const bytes = decodeAttachment(base64);
      const attachment = await saveClipboardFile(bytes, String(name ?? ""));
      if (attachment.kind === "file") {
        access.grantFileAccess([attachment.path]);
      }
      return attachDocumentText(host, attachment);
    },
    clipboardRead: () => readClipboardAttachments(host, access),
  } satisfies Partial<DocumentHandlers>;
}
