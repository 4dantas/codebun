import { Rpc } from "../src/features/lsp/client";

const documents = new Map<string, string>();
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
rpc.on("initialize", () => ({
  capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, referencesProvider: true, renameProvider: true, documentFormattingProvider: true, completionProvider: {} },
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
rpc.on("shutdown", () => null);
rpc.on("exit", () => process.exit(0));
const reader = Bun.stdin.stream().getReader();
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  rpc.feed(value);
}
