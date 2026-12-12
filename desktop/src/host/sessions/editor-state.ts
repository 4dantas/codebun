import { isAbsolute } from "node:path";
import type { EditorSelection, EditorSnapshot } from "../../../../src/ports/editor-access";

const maxEditorPaths = 200;
const maxSelectionLength = 4000;

function isEditorPath(path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && !path.includes("\0");
}

function readEditorPaths(paths: unknown): string[] {
  const editorPaths: string[] = [];
  if (!Array.isArray(paths)) return editorPaths;
  for (const path of paths) {
    if (isEditorPath(path)) editorPaths.push(path);
    if (editorPaths.length === maxEditorPaths) break;
  }
  return editorPaths;
}

function isEditorPosition(position: unknown): position is number {
  return typeof position === "number" && Number.isSafeInteger(position) && position > 0;
}

function readEditorSelection(selection: unknown): EditorSelection | undefined {
  if (!selection || typeof selection !== "object") return undefined;
  const { startLine, endLine, text } = selection as Partial<EditorSelection>;
  if (!isEditorPosition(startLine) || !isEditorPosition(endLine) ||
      endLine < startLine || typeof text !== "string") return undefined;
  return { startLine, endLine, text: text.slice(0, maxSelectionLength) };
}

export function readEditorSnapshot(input: unknown): EditorSnapshot | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { path, line, column, selection, openPaths, unsavedPaths } = input as Record<string, unknown>;
  const snapshot: EditorSnapshot = {
    openPaths: readEditorPaths(openPaths),
    unsavedPaths: readEditorPaths(unsavedPaths),
  };
  if (!isEditorPath(path)) return snapshot;
  snapshot.path = path;
  if (isEditorPosition(line)) snapshot.line = line;
  if (isEditorPosition(column)) snapshot.column = column;
  const editorSelection = readEditorSelection(selection);
  if (editorSelection) snapshot.selection = editorSelection;
  return snapshot;
}
