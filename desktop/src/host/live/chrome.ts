import { liveViewport } from "../../../../src/ports/live-browser";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { killProcessGroup, spawnDebuggingPipeProcess } from "../../../../src/adapters/process/process";
import { findChrome } from "./chrome-installations";

const COMMAND_TIMEOUT_MS = 15_000;
const VIEWPORT = { ...liveViewport, deviceScaleFactor: 1, mobile: false };
const MESSAGE_END = 0;
const PROFILE_PREFIX = "cbc-";
const MAX_SOCKET_SAFE_TEMPORARY_ROOT_LENGTH = 50;
const PROFILE_REMOVAL_RETRIES = 10;

interface PendingCommand {
  method: string;
  resolve(result: any): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

function profileRoot() {
  const root = tmpdir();
  return process.platform !== "win32" && root.length > MAX_SOCKET_SAFE_TEMPORARY_ROOT_LENGTH ? "/tmp" : root;
}

const unremovedBrowsers = new Set<() => void>();
process.on("exit", () => {
  for (const discardBrowser of unremovedBrowsers) discardBrowser();
});

export class LiveChrome {
  private readonly profileDirectory = mkdtempSync(join(profileRoot(), PROFILE_PREFIX));
  private readonly child;
  private readonly pendingCommands = new Map<number, PendingCommand>();
  private partialMessage: Buffer[] = [];
  private nextCommandId = 1;
  private sessionId?: string;
  private readonly lifetime = new AbortController();
  readonly ended = this.lifetime.signal;
  private isClosed = false;

  private constructor(executable: string) {
    try {
      this.child = spawnDebuggingPipeProcess(
        [
          executable,
          "--headless",
          "--remote-debugging-pipe",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-notifications",
          "--disable-extensions",
          "--disable-background-networking",
          "--disable-component-update",
          "--disable-sync",
          "--disable-breakpad",
          "--password-store=basic",
          "--use-mock-keychain",
          "--mute-audio",
          "--force-color-profile=srgb",
          `--user-data-dir=${this.profileDirectory}`,
        ],
        {
          TMPDIR: this.profileDirectory,
          TMP: this.profileDirectory,
          TEMP: this.profileDirectory,
        },
      );
    } catch (error) {
      this.removeProfile();
      throw error;
    }
    unremovedBrowsers.add(this.discardBrowser);
    this.child.once("error", this.discardBrowser);
    this.child.once("exit", this.discardBrowser);
    if (!this.child.stdio[3] || !this.child.stdio[4]) {
      this.discardBrowser();
      throw new Error("Chrome debugging pipes unavailable");
    }
    const commandPipe = this.child.stdio[3] as Writable;
    const replyPipe = this.child.stdio[4] as Readable;
    commandPipe.on("error", () => this.close());
    replyPipe.on("error", () => this.close());
    replyPipe.on("data", (chunk: Buffer) => this.receive(chunk));
    replyPipe.on("end", () => this.close());
  }

  static async launch(): Promise<LiveChrome> {
    const executable = findChrome();
    if (!executable) throw new Error("chrome-missing");
    const chrome = new LiveChrome(executable);
    try {
      await chrome.openPage();
      return chrome;
    } catch (error) {
      chrome.close();
      throw error;
    }
  }

  get closed() {
    return this.isClosed;
  }

  command(method: string, params: Record<string, unknown> = {}): Promise<any> {
    return this.send(method, params, this.sessionId);
  }

  close() {
    if (this.isClosed) return;
    this.isClosed = true;
    this.lifetime.abort();
    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${pending.method}: Chrome closed`));
    }
    this.pendingCommands.clear();
    if (
      this.child.pid &&
      (process.platform !== "win32" || (this.child.exitCode === null && this.child.signalCode === null))
    )
      killProcessGroup(this.child.pid);
    this.removeProfile();
  }

  private async openPage() {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    this.sessionId = sessionId;
    await this.command("Page.enable");
    await this.send("Browser.setDownloadBehavior", { behavior: "deny" });
    await this.command("Emulation.setDeviceMetricsOverride", VIEWPORT);
    await this.command("Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  private send(method: string, params: Record<string, unknown>, sessionId?: string): Promise<any> {
    if (this.isClosed) return Promise.reject(new Error(`${method}: Chrome closed`));
    const id = this.nextCommandId++;
    const message = JSON.stringify({ id, method, params, sessionId });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(id);
        reject(new Error(`${method}: timed out`));
      }, COMMAND_TIMEOUT_MS);
      this.pendingCommands.set(id, { method, resolve, reject, timer });
      (this.child.stdio[3] as Writable).write(`${message}\0`);
    });
  }

  private receive(chunk: Buffer) {
    let start = 0;
    for (let end = chunk.indexOf(MESSAGE_END); end >= 0; end = chunk.indexOf(MESSAGE_END, start)) {
      this.partialMessage.push(chunk.subarray(start, end));
      const raw = Buffer.concat(this.partialMessage).toString();
      this.partialMessage = [];
      start = end + 1;
      this.dispatch(raw);
    }
    if (start < chunk.length) this.partialMessage.push(chunk.subarray(start));
  }

  private dispatch(raw: string) {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      this.close();
      return;
    }
    if (message.method === "Inspector.targetCrashed" || message.method === "Target.detachedFromTarget") {
      this.close();
      return;
    }
    if (message.method === "Page.javascriptDialogOpening" && message.sessionId === this.sessionId) {
      void this.command("Page.handleJavaScriptDialog", { accept: false }).catch(() => this.close());
      return;
    }
    const pending = this.pendingCommands.get(message.id);
    if (!pending) return;
    this.pendingCommands.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
    else pending.resolve(message.result);
  }

  private readonly discardBrowser = () => {
    this.close();
    this.removeProfile();
    unremovedBrowsers.delete(this.discardBrowser);
  };

  private removeProfile() {
    try {
      rmSync(this.profileDirectory, { recursive: true, force: true, maxRetries: PROFILE_REMOVAL_RETRIES });
    } catch {}
  }
}
