import { expect, test } from "bun:test";
import { join } from "node:path";
import { composeMessage } from "../../src/adapters/workspace/composer-content";
import { principalTranscriptRowLimit } from "../../src/application/coordinator";
import { fakeAdapters, fixture } from "../../tests/helpers";
import { Host } from "../src/host/host";

test("conversation resources survive transcript eviction and provider changes and reflect revised replies", async () => {
  const harness = await fixture();
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: harness.repo,
    statePath: join(harness.directory, "state/db"),
    native: fakeAdapters(), plugins: [],
    rtk: { executable: null, home: harness.directory },
    pickFolder: async () => undefined, pickFiles: async () => [],
    window() {}, openExternal() {}, newWindow() {}, emit() {},
  });
  try {
    await host.start();
    const { store, conversation, main } = host.core;
    const conversationId = conversation.id;
    const library = () => host.handlers.conversationResources({ conversationId });
    const reference = join(harness.repo, "reference.png");
    const pdf = join(harness.repo, "roteiro.pdf");
    const draft = composeMessage("Veja", [
      { id: "png", name: "reference.png", kind: "file", path: reference },
      { id: "pdf", name: "roteiro.pdf", kind: "text", text: `Documento "roteiro.pdf"\nCaminho: ${JSON.stringify(pdf)}\n\ntexto` },
    ]);
    store.addMessage(conversationId, main.id, { role: "user", content: draft });
    store.addMessage(conversationId, main.id, {
      role: "activity",
      content: JSON.stringify({ kind: "write", target: "report.html", state: "done" }),
      engine: "claude",
    });
    for (let index = 0; index < principalTranscriptRowLimit; index++) store.addMessage(conversationId, main.id, {
      role: "system",
      content: "progress",
    });
    const imageReply = store.addMessage(conversationId, main.id, {
      role: "assistant",
      content: "![Mapa](<mapa%20final.png>)",
      engine: "codex",
    });
    store.addMessage(conversationId, main.id, {
      role: "assistant",
      content: "[Resultado](report.html#L2) `[exemplo](demo.md)`",
      engine: "claude",
    });
    store.addMessage(conversationId, main.id, {
      role: "activity",
      content: JSON.stringify({ kind: "edit", target: "broken.csv", state: "failed" }),
      engine: "codex",
    });
    host.core.emit("panelShow", { conversationId, url: "https://example.org/demo" });
    host.core.emit("panelShow", { conversationId, url: "https://example.org/demo" });
    expect(host.core.messages().some(row => row.text === draft)).toBe(false);
    expect(await library()).toEqual({
      outputs: [{ kind: "page", target: "https://example.org/demo" }, { kind: "file", target: "report.html", line: 2 },
        { kind: "file", target: "mapa final.png", line: undefined }],
      attachments: [{ kind: "file", target: reference }, { kind: "file", target: pdf }],
    });
    store.updateMessage(imageReply, "[Quadro](mapa.excalidraw)");
    const updated = await library();
    expect(updated.outputs.map(resource => resource.target)).toEqual(["https://example.org/demo", "report.html", "mapa.excalidraw"]);
    expect(await host.handlers.conversationResources({ conversationId: "another" })).toEqual({ outputs: [], attachments: [] });
  } finally {
    await host.shutdown();
    await harness.cleanup();
  }
});
