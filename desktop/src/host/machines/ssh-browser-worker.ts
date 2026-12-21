import { sendReply, type InputLines } from "./worker-io";
import { captureDesktop } from "../execution/desktop-capture";
import { BrowserPage } from "../live/browser-page";
import { performRequest } from "../live/browser-request";
import { LiveChrome } from "../live/chrome";

async function serveBrowser(lines: InputLines) {
  const page = new BrowserPage(await LiveChrome.launch());
  try {
    await sendReply({ ready: true });
    while (!page.closed) {
      const line = await lines.next();
      if (line.done) break;
      const reply = await performRequest(page, line.value).catch(() => ({
        error: true,
      }));
      await sendReply(reply);
    }
  } finally {
    page.close();
  }
}

export async function serveMachine(lines: InputLines) {
  const line = await lines.next();
  if (line.done) return;
  const request = JSON.parse(line.value);
  if (request.action === "browser") return serveBrowser(lines);
  if (request.action !== "display") throw new Error("Invalid display request");
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  process.once("SIGTERM", abort);
  process.once("SIGHUP", abort);
  try {
    do {
      const jpeg = await captureDesktop(request.screen, lifetime.signal);
      await sendReply({ jpeg });
    } while (!(await lines.next()).done);
  } finally {
    process.off("SIGTERM", abort);
    process.off("SIGHUP", abort);
  }
}
