import { existsSync, writeFileSync } from "node:fs";
import type { TranscriptDelta } from "../../src/contracts/protocol";

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const themeCatalogs: unknown[] = [];
const slashCatalogs: unknown[] = [];
const seen: Record<string, unknown> = { themeCatalogs, slashCatalogs };
const assistantTexts = new Map<number, string>();
let replySequence: number | undefined;
const done = () => {
  writeFileSync(process.argv[2]!, JSON.stringify(seen));
  process.exit(0);
};
setTimeout(() => {
  seen.timedOut = true;
  done();
}, 20_000);

send({ id: 1, command: "ready" });
for await (const line of console) {
  const message = JSON.parse(line);
  if (process.env.NATIVE_UI_DEBUG) console.error("ui <", line.slice(0, 300));
  if (message.event === "themes") {
    themeCatalogs.push(message.payload);
  } else if (message.event === "slashCommands") {
    slashCatalogs.push(message.payload);
  } else if (message.id === 1) {
    seen.ready = {
      snapshot: !!message.result?.snapshot,
      transcript: !!message.result?.transcript,
      themeCatalogReceived: themeCatalogs.length === 1,
      slashCatalogReceived: slashCatalogs.length === 1,
    };
    send({ id: 2, command: "submit", input: { text: "oi" } });
  } else if (message.id === 2) {
    seen.submit = message.error ?? "ok";
  } else if (message.event === "transcript") {
    const delta: TranscriptDelta = message.payload;
    if (delta.reset) assistantTexts.clear();
    for (const row of delta.rows)
      if (row.role === "assistant") assistantTexts.set(row.id, row.text);
    for (const append of delta.appends ?? [])
      assistantTexts.set(append.id, (assistantTexts.get(append.id) ?? "") + append.text);
    if (seen.reply) {
      if (delta.reset && delta.sequence !== undefined && replySequence !== undefined &&
          delta.sequence > replySequence && !delta.appends?.length)
        seen.resyncedReply = delta.rows.find((row) => row.text === seen.reply)?.text;
      continue;
    }
    const reply = [...assistantTexts.values()].find((text) => text.startsWith("Reply "));
    if (!reply) continue;
    seen.reply = reply;
    replySequence = delta.sequence;
    send({ id: 9, command: "$resyncTranscript" });
  } else if (message.id === 9) {
    seen.resync = message.error ?? "ok";
    send({ id: 3, command: "fileRead", input: { path: "main.txt" } });
  } else if (message.id === 3) {
    seen.document = message.error ?? typeof message.result;
    send({ id: 4, command: "windowAction", input: { action: "minimize" } });
  } else if (message.event === "$window") {
    seen.window = message.payload;
    send({ id: 5, command: "$saveWindowFrame", input: { x: 10, y: 20, width: 1200, height: 800, maximized: true } });
    send({ id: 6, command: "$setWindowFocused", input: { focused: true } });
    send({ id: 7, command: "filePick" });
  } else if (message.event === "$pickPaths") {
    seen.pick = message.payload;
    send({ id: 8, command: "$completePathPicker", input: { pickId: message.payload.pickId, paths: [process.argv[3]] } });
  } else if (message.id === 7) {
    seen.picked = message.result ?? message.error;
    if (process.env.NATIVE_UI_CRASH && !existsSync(process.argv[2]!)) {
      writeFileSync(process.argv[2]!, "{}");
      process.exit(3);
    }
    done();
  }
}
