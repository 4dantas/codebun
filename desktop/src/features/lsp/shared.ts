export interface ServerConfig {
  id: string;
  name: string;
  extensions: string[];
  command: string[];
  enabled: boolean;
  builtin?: boolean;
}

export interface ServerState extends ServerConfig {
  found?: string;
  running: boolean;
  error?: string;
  installCommand?: string[];
  installing?: boolean;
}

export interface SignatureParameter {
  start: number;
  end: number;
  documentation?: string;
}
export interface SignatureInformation {
  label: string;
  documentation?: string;
  parameters: SignatureParameter[];
  activeParameter?: number;
}
export interface SignatureHelp {
  signatures: SignatureInformation[];
  activeSignature: number;
  activeParameter: number;
}

export interface Point {
  line: number;
  character: number;
}
export interface Range {
  start: Point;
  end: Point;
}
export interface Position extends Point {
  path: string;
}
export interface Location {
  path: string;
  range: Range;
}
export interface TextEdit {
  range: Range;
  newText: string;
}
export interface WorkspaceSymbol {
  name: string;
  kind: number;
  container?: string;
  path: string;
  line: number;
}
export interface Diagnostic {
  range: Range;
  severity?: 1 | 2 | 3 | 4;
  message: string;
  source?: string;
  code?: string | number;
}
export interface CodeAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  diagnostics?: Diagnostic[];
  edit?: unknown;
  command?: { title: string; command: string; arguments?: unknown[] };
  data?: unknown;
}
export interface CompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  insertText?: string;
  textEdit?: TextEdit;
  documentation?: string;
}

export interface Requests {
  servers: { input: void; output: ServerState[] };
  configure: {
    input: Partial<ServerConfig> & { id: string; remove?: boolean };
    output: ServerState[];
  };
  install: { input: { id: string }; output: ServerState[] };
  open: { input: { path: string; text: string }; output: { server: string } | undefined };
  change: { input: { path: string; text: string }; output: void };
  close: { input: { path: string }; output: void };
  completion: { input: Position; output: CompletionItem[] };
  hover: { input: Position; output: { contents: string; range?: Range } | undefined };
  signatureHelp: {
    input: Position & { triggerCharacter?: string };
    output: SignatureHelp | undefined;
  };
  definition: { input: Position; output: Location[] };
  references: { input: Position; output: Location[] };
  rename: { input: Position & { newName: string }; output: Record<string, TextEdit[]> };
  format: { input: { path: string; tabSize: number; insertSpaces: boolean }; output: TextEdit[] };
  symbols: { input: { query: string }; output: WorkspaceSymbol[] | undefined };
  codeAction: { input: { path: string; range: Range }; output: CodeAction[] };
  codeActionApply: { input: { path: string; action: CodeAction }; output: Record<string, TextEdit[]> };
  problems: { input: void; output: Record<string, Diagnostic[]> };
}

export interface Notices {
  diagnostics: { workspaceId: string; path: string; diagnostics: Diagnostic[] };
  server: { id: string; running: boolean; error?: string };
}
