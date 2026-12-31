import type {
  CompletionItem,
  SignatureHelp,
  SignatureInformation,
  SignatureParameter,
} from "./shared";

export const hoverText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map(hoverText).filter(Boolean).join("\n\n");
  if (content && typeof content === "object") {
    const { value, language } = content as {
      value?: string;
      language?: string;
    };
    if (typeof value === "string")
      return language ? `\`\`\`${language}\n${value}\n\`\`\`` : value;
  }
  return "";
};
const parseCompletionEdit = (edit: any) => {
  const range = edit?.range ?? edit?.replace;
  return edit && range ? { range, newText: String(edit.newText ?? "") } : undefined;
};
const optionalCompletionFields = (completion: any) => ({
  ...(typeof completion.sortText === "string" && { sortText: completion.sortText }),
  ...(typeof completion.filterText === "string" && { filterText: completion.filterText }),
  ...(Array.isArray(completion.additionalTextEdits) && { additionalTextEdits: completion.additionalTextEdits }),
});
export const parseCompletion = (completion: any): CompletionItem => {
  return {
    label: String(completion.label ?? ""),
    kind: typeof completion.kind === "number" ? completion.kind : undefined,
    detail:
      typeof completion.detail === "string" ? completion.detail : undefined,
    insertText:
      typeof completion.insertText === "string"
        ? completion.insertText
        : undefined,
    textEdit: parseCompletionEdit(completion.textEdit),
    ...optionalCompletionFields(completion),
    documentation: hoverText(completion.documentation) || undefined,
  };
};

function locateParameter(label: string, parameter: any, searchFrom: number): [number, number] {
  if (Array.isArray(parameter?.label)) {
    const [start, end] = parameter.label;
    return [start, end];
  }
  const text = String(parameter?.label ?? "");
  const found = text ? label.indexOf(text, searchFrom) : -1;
  return found >= 0 ? [found, found + text.length] : [0, 0];
}

const parseSignature = (signature: any): SignatureInformation => {
  const label = String(signature?.label ?? "");
  let searchFrom = 0;
  const parameters = (Array.isArray(signature?.parameters) ? signature.parameters : []).map(
    (parameter: any): SignatureParameter => {
      const [start, end] = locateParameter(label, parameter, searchFrom);
      searchFrom = Math.max(searchFrom, end);
      return { start, end, documentation: hoverText(parameter?.documentation) || undefined };
    },
  );
  return {
    label,
    documentation: hoverText(signature?.documentation) || undefined,
    parameters,
    activeParameter:
      typeof signature?.activeParameter === "number" ? signature.activeParameter : undefined,
  };
};
export const parseSignatureHelp = (help: any): SignatureHelp | undefined => {
  if (!Array.isArray(help?.signatures) || !help.signatures.length) return undefined;
  return {
    signatures: help.signatures.map(parseSignature),
    activeSignature: help.activeSignature ?? 0,
    activeParameter: help.activeParameter ?? 0,
  };
};
