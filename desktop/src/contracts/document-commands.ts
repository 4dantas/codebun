import type { Attachment } from "../../../src/domain/types";
import type { FileEntry, Preview, TextFormat } from "../../../src/domain/workspace-files";
import type { FileRevision } from "./file-history";
import type { ReplacementPreview, ReplacementReceipt } from "./replacements";

export interface DocumentCommands {
  fileList(input: { path: string }): FileEntry[];
  fileRead(input: { path: string; metadataOnly?: boolean }): Preview;
  fileSave(input: {
    path: string;
    text: string;
    expectedMtimeMs: number;
    expectedText?: string;
    format?: TextFormat | null;
  }): number;
  fileHistoryList(input: { path: string }): FileRevision[];
  fileHistoryRead(input: { path: string; id: string }): string | null;
  fileCheckpoints(input: { path: string }): {
    checkpointRef: string;
    rootId: string;
    number: number;
    createdAt: string;
    sessionTitle: string;
  }[];
  readFileCheckpoint(input: {
    path: string;
    rootId: string;
    checkpointRef: string;
  }): string | null;
  fileSaveAs(input: {
    sourcePath: string;
    text: string;
    suggestedName?: string;
    format?: TextFormat | null;
  }): { path: string; mtimeMs: number } | null;
  readFileBase64(input: { path: string }): string;
  fileCreate(input: { path: string; directory?: boolean }): void;
  fileRename(input: { from: string; to: string }): void;
  fileCopy(input: { from: string; to: string }): void;
  fileTrash(input: { path: string }): void;
  fileResolve(input: {
    path: string;
    directory?: string;
    rootId?: string;
  }): Pick<FileEntry, "path" | "directory"> | null;
  fileSearch(input: {
    query: string;
    rootId?: string;
    folders?: boolean;
  }): string[];
  mentionSources(): {
    machines: { id: string; title: string; detail: string }[];
    terminals: { id: string; title: string }[];
    sessions: { id: string; title: string }[];
  };
  mentionRead(input: { kind: "terminal" | "session" | "machine"; id?: string }): Attachment;
  searchText(input: {
    query: string;
    rootId?: string;
    regex?: boolean;
    matchCase?: boolean;
  }): { path: string; line: number; column?: number; text: string }[];
  replacePreview(input: {
    rootId: string;
    query: string;
    replacement: string;
    paths: string[];
    regex?: boolean;
    matchCase?: boolean;
  }): ReplacementPreview;
  replaceApply(input: { rootId: string; id: string }): ReplacementReceipt;
  replaceUndo(input: { rootId: string; id: string }): ReplacementReceipt;
  replaceLatest(input: { rootId: string }): ReplacementReceipt | undefined;
  filePick(input?: { openWorkspace?: boolean }): string[];
  fileAttach(input: { paths: string[] }): Attachment[];

  attachBytes(input: { name: string; base64: string }): Attachment;
  clipboardRead(): { attachments: Attachment[] } | { text: string };
}

export const documentServiceId = "files";

const documentCommandNames = {
  fileList: true,
  fileRead: true,
  fileSave: true,
  fileHistoryList: true,
  fileHistoryRead: true,
  fileCheckpoints: true,
  readFileCheckpoint: true,
  fileSaveAs: true,
  readFileBase64: true,
  fileCreate: true,
  fileRename: true,
  fileCopy: true,
  fileTrash: true,
  fileResolve: true,
  fileSearch: true,
  mentionSources: true,
  mentionRead: true,
  searchText: true,
  replacePreview: true,
  replaceApply: true,
  replaceUndo: true,
  replaceLatest: true,
  filePick: true,
  fileAttach: true,
  attachBytes: true,
  clipboardRead: true,
} satisfies Record<keyof DocumentCommands, true>;

export function isDocumentCommand(
  commandName: string,
): commandName is keyof DocumentCommands {
  return Object.hasOwn(documentCommandNames, commandName);
}
