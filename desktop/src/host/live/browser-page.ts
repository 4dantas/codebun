import { preparePrivateField } from "./private-field";
import { createHash } from "node:crypto";
import type { BrowserInput, BrowserAction } from "../../../../src/ports/live-browser";
import { liveViewport } from "../../../../src/ports/live-browser";
import { maxJpegCharacters } from "../../contracts/live-frame";
import type { LiveChrome } from "./chrome";

const screenshotQuality = 72;
const renderDelayMs = 75;
const virtualKeys: Record<string, number> = {
  Enter: 13,
  Backspace: 8,
  Tab: 9,
  Escape: 27,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
};

export type BrowserConnection = Pick<LiveChrome, "command" | "close" | "closed" | "ended">;

export class BrowserPage {
  readonly remote: boolean = false;
  private lastDigest?: string;
  private sequence = 0;
  private isPrivate = false;

  async prepareField(origin: string, selector: string) {
    if (this.isPrivate) throw new Error("Private browser");
    const field = await preparePrivateField(this.chrome, origin, selector);
    return {
      dispose: field.dispose,
      execute: (secret: string) => {
        if (this.isPrivate) throw new Error("Private browser");
        this.isPrivate = true;
        return field.write(secret);
      },
    };
  }

  constructor(private readonly chrome: BrowserConnection) {}

  get ended() {
    return this.chrome.ended;
  }

  get closed() {
    return this.chrome.closed;
  }

  close() {
    this.chrome.close();
  }

  async act(action: Exclude<BrowserAction, { type: "close" }>) {
    if (this.isPrivate) throw new Error("Private browser. Close this page to resume agent control.");
    if (action.type === "open") await this.navigate(action.url);
    else if (action.type !== "view") await this.dispatch(action);
    return this.afterAction();
  }

  private async navigate(url: string) {
    const navigation = await this.chrome.command("Page.navigate", { url });
    if (navigation.errorText) throw new Error(navigation.errorText);
  }

  async dispatch(input: BrowserInput) {
    switch (input.type) {
      case "key":
        return this.pressKey(input.key);
      case "text":
        await this.chrome.command("Input.insertText", { text: input.text });
        break;
      case "click": {
        const point = { x: input.x, y: input.y, button: "left", clickCount: 1 };
        await this.chrome.command("Input.dispatchMouseEvent", { type: "mousePressed", ...point, buttons: 1 });
        await this.chrome.command("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          ...point,
          buttons: 0,
        });
        break;
      }
      case "scroll":
        await this.chrome.command("Input.dispatchMouseEvent", { ...input, type: "mouseWheel" });
        break;
    }
  }

  private async pressKey(key: string) {
    if (!Object.hasOwn(virtualKeys, key)) throw new Error("Unsupported browser key");
    const event = { key, code: key, windowsVirtualKeyCode: virtualKeys[key] };
    await this.chrome.command("Input.dispatchKeyEvent", {
      type: "keyDown",
      ...event,
      ...(key === "Enter" && { text: "\r" }),
    });
    await this.chrome.command("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  }

  async screenshot() {
    if (this.isPrivate) throw new Error("Private browser");
    const image = await this.chrome.command("Page.captureScreenshot", {
      format: "jpeg",
      quality: screenshotQuality,
      fromSurface: true,
      captureBeyondViewport: false,
    });
    if (typeof image.data !== "string" || !image.data || image.data.length > maxJpegCharacters)
      throw new Error("Invalid live browser frame");
    return image.data as string;
  }

  private async afterAction() {
    await Bun.sleep(renderDelayMs);
    return { jpeg: await this.screenshot() };
  }

  async frame(after?: number) {
    if (this.isPrivate) return { ...liveViewport, sequence: this.sequence, jpeg: undefined };
    const jpeg = await this.screenshot();
    const digest = createHash("sha256").update(jpeg).digest("hex");
    if (digest !== this.lastDigest) {
      this.lastDigest = digest;
      this.sequence++;
    }
    return { ...liveViewport, sequence: this.sequence, ...(after !== this.sequence && { jpeg }) };
  }
}

export type BrowserEndpoint = Pick<
  BrowserPage,
  "act" | "frame" | "dispatch" | "closed" | "close" | "remote" | "ended"
> & Partial<Pick<BrowserPage, "prepareField">>;
