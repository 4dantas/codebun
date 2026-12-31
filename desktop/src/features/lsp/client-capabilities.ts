export const clientCapabilities = {
  textDocument: {
    synchronization: { didSave: false },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    semanticTokens: {
      requests: { range: true, full: true },
      tokenTypes: [
        "namespace", "type", "class", "enum", "interface", "struct", "typeParameter",
        "parameter", "variable", "property", "enumMember", "event", "function",
        "method", "macro", "keyword", "modifier", "comment", "string", "number",
        "regexp", "operator", "decorator",
      ],
      tokenModifiers: [
        "declaration", "definition", "readonly", "static", "deprecated", "abstract",
        "async", "modification", "documentation", "defaultLibrary",
      ],
      formats: ["relative"],
      overlappingTokenSupport: false,
      multilineTokenSupport: false,
      augmentsSyntaxTokens: true,
    },
    completion: {
      completionItem: {
        snippetSupport: false,
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
        documentationFormat: ["plaintext", "markdown"],
      },
    },
    hover: { contentFormat: ["plaintext", "markdown"] },
    signatureHelp: {
      signatureInformation: {
        documentationFormat: ["plaintext", "markdown"],
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true,
      },
      contextSupport: true,
    },
    definition: {},
    references: {},
    callHierarchy: {},
    rename: {},
    formatting: {},
    codeLens: {},
    inlayHint: { resolveSupport: { properties: ["textEdits"] } },
    codeAction: {
      codeActionLiteralSupport: {
        codeActionKind: {
          valueSet: [
            "",
            "quickfix",
            "refactor",
            "refactor.extract",
            "refactor.inline",
            "refactor.rewrite",
            "source",
            "source.organizeImports",
            "source.fixAll",
          ],
        },
      },
      isPreferredSupport: true,
      disabledSupport: true,
      dataSupport: true,
      resolveSupport: { properties: ["edit"] },
    },
    publishDiagnostics: { versionSupport: true },
  },
  workspace: {
    workspaceFolders: true,
    configuration: true,
    symbol: {},
    applyEdit: true,
    executeCommand: {},
  },
};
