import { textIn } from "../../../../src/i18n/core";
import type {
  DiagnosticSeverity,
  EditorAccess,
  EditorDiagnostic,
  EditorDiagnostics,
  EditorSnapshot,
} from "../../../../src/ports/editor-access";
import type { Locale } from "../../contracts/protocol";
import type { FeatureServices } from "../../features/kernel/services";
interface PublishedDiagnostic {
  range: { start: { line: number; character: number } };
  severity?: 1 | 2 | 3 | 4;
  message: string;
  source?: string;
  code?: string | number;
}

interface DiagnosisResponse {
  diagnostics: Record<string, PublishedDiagnostic[]>;
  checkedPaths: string[];
  unsupportedPaths: string[];
}

const maxEditorDiagnostics = 200;
const severityByPriority = { 1: "error", 2: "warning", 3: "information", 4: "hint" } as const;
const priorityBySeverity: Record<DiagnosticSeverity, number> = {
  error: 1,
  warning: 2,
  information: 3,
  hint: 4,
};

function toEditorDiagnostic(path: string, diagnostic: PublishedDiagnostic): EditorDiagnostic {
  return {
    path,
    line: diagnostic.range.start.line + 1,
    column: diagnostic.range.start.character + 1,
    severity: severityByPriority[diagnostic.severity ?? 1] ?? "error",
    message: diagnostic.message,
    source: diagnostic.source,
    code: diagnostic.code === undefined ? undefined : String(diagnostic.code),
  };
}

function toEditorDiagnostics(diagnosis: DiagnosisResponse): EditorDiagnostics {
  const diagnostics = Object.entries(diagnosis.diagnostics)
    .flatMap(([path, published]) => published.map((diagnostic) => toEditorDiagnostic(path, diagnostic)))
    .sort((first, second) => priorityBySeverity[first.severity] - priorityBySeverity[second.severity]);
  return {
    diagnostics: diagnostics.slice(0, maxEditorDiagnostics),
    checkedPaths: diagnosis.checkedPaths,
    unsupportedPaths: diagnosis.unsupportedPaths,
    truncated: diagnostics.length > maxEditorDiagnostics,
  };
}

interface EditorAccessContext {
  readonly features: Pick<FeatureServices, "call" | "map">;
  readonly editorSnapshot?: EditorSnapshot;
  readonly locale: Locale;
}

export function createEditorAccess(
  context: EditorAccessContext,
  isCurrentSession: () => boolean,
): EditorAccess {
  return {
    async diagnostics(paths) {
      if (!context.features.map().lsp)
        throw new Error(textIn(context.locale, "plugins.featureOff", { name: "LSP" }));
      const diagnosis = await context.features.call("lsp", "diagnose", { paths }) as DiagnosisResponse;
      return toEditorDiagnostics(diagnosis);
    },
    snapshot: () => context.editorSnapshot,
    isConversationOpen: isCurrentSession,
    canDrawOnWhiteboard: () => isCurrentSession() && context.features.map().excalidraw !== false,
  };
}
