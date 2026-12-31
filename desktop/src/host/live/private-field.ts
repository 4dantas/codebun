import { randomUUID } from "node:crypto";
import type { BrowserConnection } from "./browser-page";

const prepareField = `(origin, selector) => {
  const url = location.href;
  const field = document.querySelector(selector);
  function matchesField() {
    if (window !== window.top || location.origin !== origin || location.href !== url ||
        !(field instanceof HTMLInputElement) || !field.isConnected || field.ownerDocument !== document ||
        field.matches(":disabled") || field.readOnly || !["password","text","email","search","tel","url"].includes(field.type) ||
        !field.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return false;
    const matches = document.querySelectorAll(selector);
    if (matches.length !== 1 || matches[0] !== field) return false;
    const bounds = field.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0 &&
      document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2) === field;
  }
  if (!matchesField()) return null;
  return function writeValue(credential) {
    if (!matchesField()) return false;
    field.value = credential;
    if (field.value !== credential) {
      field.value = "";
      return false;
    }
    field.dispatchEvent(new Event("input", {bubbles:true}));
    field.dispatchEvent(new Event("change", {bubbles:true}));
    return true;
  };
}`;

export async function preparePrivateField(chrome: BrowserConnection, origin: string, selector: string) {
  const frame = (await chrome.command("Page.getFrameTree")).frameTree.frame;
  if (!origin.startsWith("https://") || new URL(frame.url).origin !== origin || !frame.loaderId)
    throw new Error("Unexpected private field origin");
  const world = await chrome.command("Page.createIsolatedWorld", {
    frameId: frame.id,
    worldName: randomUUID(),
  });
  if (!Number.isInteger(world.executionContextId)) throw new Error("Missing isolated context");
  const prepared = await chrome.command("Runtime.evaluate", {
    contextId: world.executionContextId,
    expression: "(" + prepareField + ")(" + JSON.stringify(origin) + "," + JSON.stringify(selector) + ")",
  });
  const objectId = prepared.result?.objectId;
  if (prepared.exceptionDetails || !objectId || prepared.result.type !== "function")
    throw new Error("No unique visible private field");
  return {
    dispose: () => chrome.command("Runtime.releaseObject", { objectId }).catch(() => {}),
    async write(secret: string) {
      const response = await chrome
        .command("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: "function(credential) { return this(credential); }",
          arguments: [{ value: secret }],
          returnByValue: true,
        })
        .catch(() => undefined);
      if (response?.result?.value !== true || response.exceptionDetails)
        throw new Error("Private fill failed");
      return { filled: true as const };
    },
  };
}
