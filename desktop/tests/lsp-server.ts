import { Rpc } from "../src/features/lsp/client";

const documents = new Map<string, string>();
const semanticMode = process.argv[2];
const semanticLegend = { tokenTypes: ["variable", "function"], tokenModifiers: ["readonly"] };
const rpc = new Rpc((text) => void process.stdout.write(text), 0);
const publish = (uri: string, text: string) =>
  rpc.notify("textDocument/publishDiagnostics", {
    uri,
    diagnostics: text
      .split("\n")
      .flatMap((line, index) =>
        line.includes("TODO")
          ? [{ range: { start: { line: index, character: 0 }, end: { line: index, character: line.length } }, severity: 2, message: "TODO found", source: "fake" }]
          : [],
      ),
  });
rpc.on("initialize", ({ capabilities }) => ({
  capabilities: {
    textDocumentSync: 1, hoverProvider: true, definitionProvider: true, referencesProvider: true, renameProvider: true, documentFormattingProvider: true, completionProvider: {},
    codeLensProvider: { resolveProvider: true }, inlayHintProvider: { resolveProvider: true },
    semanticTokensProvider: semanticMode && capabilities.textDocument.semanticTokens?.formats.includes("relative")
      ? { legend: semanticLegend, range: semanticMode === "range", full: { delta: true } }
      : undefined,
  },
}));
rpc.on("initialized", () => {});
rpc.on("textDocument/didOpen", ({ textDocument }) => {
  documents.set(textDocument.uri, textDocument.text);
  publish(textDocument.uri, textDocument.text);
});
rpc.on("textDocument/didChange", ({ textDocument, contentChanges }) => {
  documents.set(textDocument.uri, contentChanges[0].text);
  publish(textDocument.uri, contentChanges[0].text);
});
rpc.on("textDocument/didClose", ({ textDocument }) => void documents.delete(textDocument.uri));
rpc.on("textDocument/hover", ({ position }) => ({
  contents: { kind: "markdown", value: `hovered ${position.line}:${position.character}` },
  range: { start: position, end: { line: position.line, character: position.character + 1 } },
}));
rpc.on("textDocument/definition", ({ textDocument }) => [
  { uri: textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } },
]);
rpc.on("textDocument/references", ({ textDocument }) => [
  { uri: textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } },
  { uri: textDocument.uri.replace(/[^/]+$/, "other.ts"), range: { start: { line: 2, character: 4 }, end: { line: 2, character: 7 } } },
]);
rpc.on("textDocument/rename", ({ textDocument, newName }) => ({
  changes: { [textDocument.uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: newName }] },
}));
rpc.on("textDocument/formatting", () => [
  { range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, newText: "formatted\n" },
]);
rpc.on("textDocument/completion", () => ({ items: [{ label: "hello", kind: 3, detail: "fn", documentation: { kind: "plaintext", value: "says hi" } }] }));
rpc.on("textDocument/semanticTokens/range", ({ textDocument, range }) => {
  if (semanticMode !== "range" || !documents.has(textDocument.uri)) throw new Error("Unexpected semantic token range request");
  return { data: [range.start.line, range.start.character, 1, 0, 1] };
});
rpc.on("textDocument/semanticTokens/full", ({ textDocument, range }) => {
  if (semanticMode !== "full" || range || !documents.has(textDocument.uri)) throw new Error("Unexpected full semantic token request");
  return { resultId: "full", data: [0, 1, 1, 1, 0] };
});
const firstPosition = { line: 0, character: 0 };
const firstRange = { start: firstPosition, end: firstPosition };
rpc.on("textDocument/codeLens", ({ textDocument }) => {
  const text = documents.get(textDocument.uri);
  return text ? [
    { range: firstRange, data: { uri: textDocument.uri, text } },
    { range: firstRange, command: { title: "Show references", command: "editor.action.showReferences" } },
  ] : null;
});
rpc.on("codeLens/resolve", (lens) => ({
  ...lens,
  command: { title: `Run ${lens.data.text}`, command: "test.run", arguments: [lens.data.uri, lens.data.text] },
}));
rpc.on("workspace/executeCommand", async ({ command, arguments: [uri, newText] }) => {
  if (command !== "test.run") throw new Error(`Unknown command ${command}`);
  const reply = await rpc.request<{ applied: boolean }>("workspace/applyEdit", {
    edit: { changes: { [uri]: [{ range: firstRange, newText }] } },
  });
  if (!reply.applied) throw new Error("The command edit was rejected");
});
rpc.on("textDocument/inlayHint", ({ textDocument, range }) => {
  const text = documents.get(textDocument.uri);
  return text ? [{ position: range.end, label: [{ value: ": " }, { value: "number" }], data: { revision: text } }] : null;
});
rpc.on("inlayHint/resolve", (hint) => ({
  ...hint,
  textEdits: [{ range: { start: hint.position, end: hint.position }, newText: ": number" }],
}));
rpc.on("shutdown", () => null);
rpc.on("exit", () => process.exit(0));
const reader = Bun.stdin.stream().getReader();
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  rpc.feed(value);
}
