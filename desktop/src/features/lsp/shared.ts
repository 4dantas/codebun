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
export interface SemanticTokensLegend {
  tokenTypes: string[];
  tokenModifiers: string[];
}
export interface SemanticTokens {
  legend: SemanticTokensLegend;
  data: number[];
}
export interface Position extends Point {
  path: string;
}
export interface Location {
  path: string;
  range: Range;
}
export interface CallHierarchyItem extends Location {
  uri: string;
  name: string;
  kind: number;
  selectionRange: Range;
  detail?: string;
  tags?: number[];
  data?: unknown;
}
export type PreparedCallHierarchy =
  | { supported: false }
  | { supported: true; items: CallHierarchyItem[] };
export interface CallHierarchyRequest {
  path: string;
  item: CallHierarchyItem;
}
export interface CallHierarchyCall {
  item: CallHierarchyItem;
  sites: Location[];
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
export interface Diagnosis {
  diagnostics: Record<string, Diagnostic[]>;
  checkedPaths: string[];
  unsupportedPaths: string[];
}
export interface Command {
  title: string;
  command: string;
  arguments?: unknown[];
}
export interface CodeLens {
  range: Range;
  command?: Command;
  data?: unknown;
}
export interface InlayHint {
  position: Point;
  label: string | { value: string }[];
  kind?: 1 | 2;
  textEdits?: TextEdit[];
  paddingLeft?: boolean;
  paddingRight?: boolean;
  data?: unknown;
}
export interface CodeAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  diagnostics?: Diagnostic[];
  edit?: unknown;
  command?: Command;
  data?: unknown;
}
export interface CompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  insertText?: string;
  textEdit?: TextEdit;
  filterText?: string;
  sortText?: string;
  additionalTextEdits?: TextEdit[];
  documentation?: string;
}

export interface DocumentSymbol {
  name: string;
  kind: number;
  range?: Range;
  location?: { uri: string; range: Range };
  selectionRange?: Range;
  children?: DocumentSymbol[];
}

export interface Requests {
  servers: { input: void; output: ServerState[] };
  configure: {
    input: Partial<ServerConfig> & { id: string; remove?: boolean };
    output: ServerState[];
  };
  install: { input: { id: string }; output: ServerState[] };
  open: { input: { path: string; text: string }; output: { server: string; semanticTokens?: true } | undefined };
  change: { input: { path: string; text: string }; output: void };
  close: { input: { path: string }; output: void };
  documentSymbols: { input: { path: string }; output: DocumentSymbol[] | undefined };
  completion: { input: Position; output: CompletionItem[] };
  hover: { input: Position; output: { contents: string; range?: Range } | undefined };
  semanticTokens: { input: { path: string; range: Range }; output: SemanticTokens | undefined };
  signatureHelp: {
    input: Position & { triggerCharacter?: string };
    output: SignatureHelp | undefined;
  };
  definition: { input: Position; output: Location[] };
  references: { input: Position & { includeDeclaration?: boolean }; output: Location[] };
  prepareCallHierarchy: { input: Position; output: PreparedCallHierarchy };
  "callHierarchy/incomingCalls": { input: CallHierarchyRequest; output: CallHierarchyCall[] };
  "callHierarchy/outgoingCalls": { input: CallHierarchyRequest; output: CallHierarchyCall[] };
  rename: { input: Position & { newName: string }; output: Record<string, TextEdit[]> };
  format: { input: { path: string; tabSize: number; insertSpaces: boolean }; output: TextEdit[] };
  symbols: { input: { query: string }; output: WorkspaceSymbol[] | undefined };
  codeAction: { input: { path: string; range: Range; only?: string }; output: CodeAction[] };
  codeActionApply: { input: { path: string; action: CodeAction }; output: Record<string, TextEdit[]> };
  codeLens: { input: { path: string }; output: CodeLens[] };
  codeLensResolve: { input: { path: string; lens: CodeLens }; output: CodeLens };
  codeLensExecute: { input: { path: string; command: Command }; output: Record<string, TextEdit[]> };
  inlayHint: { input: { path: string; range: Range }; output: InlayHint[] };
  inlayHintResolve: { input: { path: string; hint: InlayHint }; output: InlayHint };
  problems: { input: void; output: Record<string, Diagnostic[]> };
  diagnose: { input: { paths?: string[]; timeoutMs?: number }; output: Diagnosis };
}

export interface Notices {
  diagnostics: { workspaceId: string; path: string; diagnostics: Diagnostic[] };
  server: { id: string; running: boolean; error?: string };
}
