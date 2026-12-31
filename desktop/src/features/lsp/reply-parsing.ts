import { isFileUri, toPath } from "./file-uris";
import type { CodeAction, Location, TextEdit, WorkspaceSymbol } from "./shared";

const symbolLimit = 200;

export const parseLocations = (result: unknown): Location[] =>
  (Array.isArray(result) ? result : result ? [result] : []).flatMap(
    (location: any) => {
      const uri = location?.uri ?? location?.targetUri;
      const range =
        location?.range ??
        location?.targetSelectionRange ??
        location?.targetRange;
      return isFileUri(uri) && range ? [{ path: toPath(uri), range }] : [];
    },
  );
function parseTextEdits(edits: unknown[], invalidEdit: string): TextEdit[] {
  return edits.map((edit: any) => {
    if (!edit?.range || typeof edit.newText !== "string") throw new Error(invalidEdit);
    return { range: edit.range, newText: edit.newText };
  });
}

export function parseWorkspaceEdits(
  workspaceEdit: any,
  documentVersions: Map<string, number>,
  invalidEdit: string,
) {
  const editsByPath: Record<string, TextEdit[]> = {};
  const addEdits = (uri: unknown, edits: unknown, version?: number) => {
    if (!isFileUri(uri) || !Array.isArray(edits)) throw new Error(invalidEdit);
    const path = toPath(uri);
    if (version != null && documentVersions.get(path) !== version) throw new Error(invalidEdit);
    if (edits.length) (editsByPath[path] ??= []).push(...parseTextEdits(edits, invalidEdit));
  };
  for (const [uri, edits] of Object.entries(workspaceEdit?.changes ?? {}))
    addEdits(uri, edits);
  for (const change of workspaceEdit?.documentChanges ?? [])
    addEdits(change?.textDocument?.uri, change?.edits, change?.textDocument?.version);
  return editsByPath;
}

export const parseWorkspaceSymbols = (result: unknown): WorkspaceSymbol[] =>
  (Array.isArray(result) ? result : []).flatMap((symbol: any) => {
    const uri = symbol?.location?.uri;
    if (!isFileUri(uri) || !symbol.name) return [];
    const hasContainer =
      typeof symbol.containerName === "string" && symbol.containerName;
    return [
      {
        name: String(symbol.name),
        kind: typeof symbol.kind === "number" ? symbol.kind : 0,
        container: hasContainer ? symbol.containerName : undefined,
        path: toPath(uri),
        line: symbol.location.range?.start?.line ?? 0,
      },
    ];
  });

export const firstSymbols = (symbols: WorkspaceSymbol[][]) => symbols.flat().slice(0, symbolLimit);

export const parseCodeActions = (result: unknown): CodeAction[] =>
  (Array.isArray(result) ? result : []).flatMap((action: any): CodeAction[] => {
    if (typeof action?.title !== "string" || action.disabled) return [];
    if (typeof action.command !== "string") return [action];
    const { title, command } = action;
    return [
      { title, command: { title, command, arguments: action.arguments } },
    ];
  });
