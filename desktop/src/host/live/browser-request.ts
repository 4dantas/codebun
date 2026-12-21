import { parseBrowserAction } from "../../../../src/adapters/mcp/live-browser";
import type { BrowserPage } from "./browser-page";

export async function performRequest(page: BrowserPage, message: string) {
  const request = JSON.parse(message);
  if (request.type === "frame") {
    if (request.after !== undefined && !Number.isSafeInteger(request.after))
      throw new Error("Invalid sequence");
    return page.frame(request.after);
  }
  if (request.type === "act") {
    const action = parseBrowserAction(request.action);
    if (action.type !== "close") return page.act(action);
  }
  if (request.type === "input") {
    const input = parseBrowserAction(request.input);
    if (
      input.type !== "open" &&
      input.type !== "view" &&
      input.type !== "close"
    ) {
      await page.dispatch(input);
      return { accepted: true };
    }
  }
  throw new Error("Invalid browser action");
}
