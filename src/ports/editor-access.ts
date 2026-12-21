export type DiagnosticSeverity = "error" | "warning" | "information" | "hint";

export interface EditorDiagnostic {
  path: string;
  line: number;
  column: number;
  severity: DiagnosticSeverity;
  message: string;
  source?: string;
  code?: string;
}

export interface EditorDiagnostics {
  diagnostics: EditorDiagnostic[];
  checkedPaths: string[];
  unsupportedPaths: string[];
  truncated: boolean;
}

export interface EditorSelection {
  startLine: number;
  endLine: number;
  text: string;
}

export interface EditorSnapshot {
  path?: string;
  line?: number;
  column?: number;
  selection?: EditorSelection;
  openPaths: string[];
  unsavedPaths: string[];
}

export interface EditorAccess {
  diagnostics(paths: string[] | undefined): Promise<EditorDiagnostics>;
  snapshot(): EditorSnapshot | undefined;
  canDrawOnWhiteboard(): boolean;
  isConversationOpen(): boolean;
}
