import { accountEnvironment } from "../../../../src/adapters/engines/account-environment";
import type { TerminalFactory, TerminalPort, TerminalSpec } from "../ports/host-ports";
import { randomUUID } from "node:crypto";
import type { TerminalInfo } from "../../contracts/protocol";

interface TerminalSize {
  cols: number;
  rows: number;
}

interface RunningTerminal {
  summary: TerminalInfo;
  workspaceId?: string;
  process: Bun.Subprocess;
  size: TerminalSize;
  scrollback: string;
  pendingOutput: string;
}

interface ProcessSetup {
  cwd: string;
  size: TerminalSize;
  environment?: NodeJS.ProcessEnv;
}

const scrollbackCharacters = 200_000;

export function selectTerminalShell() {
  if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
  return process.env.SHELL || "/bin/sh";
}

export class Terminals implements TerminalPort {
  private running = new Map<string, RunningTerminal>();
  private outputFlushTimer?: ReturnType<typeof setTimeout>;
  constructor(
    private onOutput: (
      id: string,
      output: string,
      workspaceId?: string,
    ) => void,
    private onChange: () => void,
  ) {}
  list(workspaceId?: string): TerminalInfo[] {
    return [...this.running.values()]
      .filter(
        (terminal) =>
          !workspaceId ||
          !terminal.workspaceId ||
          terminal.workspaceId === workspaceId,
      )
      .map((terminal) => terminal.summary);
  }
  private findVisibleTerminal(id: string, workspaceId?: string) {
    const terminal = this.running.get(id);
    return !workspaceId ||
      !terminal?.workspaceId ||
      terminal.workspaceId === workspaceId
      ? terminal
      : undefined;
  }
  open(options: TerminalSpec) {
    const id = randomUUID();
    const summary: TerminalInfo = {
      id,
      title: this.titleFor(options),
      kind: options.kind,
      engine: options.engine,
      rootId: options.rootId,
      cwd: options.cwd,
      commandId: options.commandId,
      ...(options.hidden && { hidden: true }),
    };
    const size = { cols: options.cols ?? 80, rows: options.rows ?? 24 };
    const environment = options.environment ?? (options.kind === "login" && options.engine ? accountEnvironment(options.engine) : undefined);
    const child = this.spawnProcess(id, options.command, { cwd: options.cwd, size, environment });
    this.running.set(id, {
      summary,
      workspaceId: options.workspaceId,
      process: child,
      size,
      scrollback: "",
      pendingOutput: "",
    });
    const exited = child.exited.then((code) => {
      this.flushOutput();
      const terminal = this.running.get(id);
      if (!terminal) return code;
      summary.exitCode = code;
      if (summary.kind === "command") {
        summary.commandExitCode = code;
        if (!summary.hidden) this.openCommandShell(terminal);
      }
      this.onChange();
      return code;
    });
    this.onChange();
    return { terminal: summary, exited };
  }
  private titleFor({ title, kind, workspaceId }: TerminalSpec) {
    if (kind !== "shell") return title;
    const taken = new Set(this.list(workspaceId).map((terminal) => terminal.title));
    let candidate = title;
    for (let ordinal = 2; taken.has(candidate); ordinal++) candidate = `${title} ${ordinal}`;
    return candidate;
  }
  private spawnProcess(id: string, command: string[], { cwd, size, environment = process.env }: ProcessSetup) {
    const decoder = new TextDecoder();
    return Bun.spawn(command, {
      cwd,
      env: { ...environment, TERM: "xterm-256color", COLORTERM: "truecolor" },
      terminal: {
        ...size,
        data: (_terminal, chunk) => this.appendOutput(id, decoder.decode(chunk, { stream: true })),
      },
    });
  }
  private appendOutput(id: string, text: string) {
    const terminal = this.running.get(id);
    if (!terminal) return;
    terminal.scrollback = (terminal.scrollback + text).slice(-scrollbackCharacters);
    if (terminal.summary.hidden) return;
    terminal.pendingOutput += text;
    this.outputFlushTimer ??= setTimeout(() => this.flushOutput(), 16);
  }
  private openCommandShell(terminal: RunningTerminal) {
    const { id, cwd } = terminal.summary;
    if (!cwd) return;
    try {
      const shell = this.spawnProcess(id, [selectTerminalShell()], { cwd, size: terminal.size });
      terminal.process.terminal?.close();
      terminal.process = shell;
      delete terminal.summary.exitCode;
      this.appendOutput(id, "\r\n");
      void shell.exited.then((code) => {
        if (!this.running.has(id)) return;
        this.flushOutput();
        terminal.summary.exitCode = code;
        this.onChange();
      });
    } catch (error) {
      this.appendOutput(id, `\r\n${String(error)}\r\n`);
    }
  }
  private flushOutput() {
    clearTimeout(this.outputFlushTimer);
    this.outputFlushTimer = undefined;
    for (const [id, terminal] of this.running) {
      if (!terminal.pendingOutput) continue;
      const outputToSend = terminal.pendingOutput;
      terminal.pendingOutput = "";
      this.onOutput(id, outputToSend, terminal.workspaceId);
    }
  }
  attach(id: string, workspaceId?: string) {
    this.flushOutput();
    return this.findVisibleTerminal(id, workspaceId)?.scrollback ?? "";
  }
  reveal(id: string, workspaceId?: string) {
    const terminal = this.findVisibleTerminal(id, workspaceId);
    if (!terminal) return false;
    if (terminal.summary.hidden) {
      delete terminal.summary.hidden;
      if (terminal.summary.commandExitCode !== undefined) this.openCommandShell(terminal);
      this.onChange();
    }
    return true;
  }
  write(id: string, input: string, workspaceId?: string) {
    this.findVisibleTerminal(id, workspaceId)?.process.terminal?.write(input);
  }
  resize(id: string, cols: number, rows: number, workspaceId?: string) {
    const terminal = this.findVisibleTerminal(id, workspaceId);
    if (!terminal) return;
    terminal.size = { cols, rows };
    const pty = terminal.process.terminal;
    if (pty && !pty.closed) pty.resize(cols, rows);
  }
  close(id: string, workspaceId?: string) {
    const terminal = this.findVisibleTerminal(id, workspaceId);
    if (!terminal) return;
    if (terminal.summary.exitCode === undefined) {
      if (terminal.summary.kind === "command" && process.platform !== "win32") {
        try {
          process.kill(-terminal.process.pid, "SIGTERM");
        } catch {
          terminal.process.kill();
        }
      } else terminal.process.kill();
    }
    terminal.process.terminal?.close();
    this.running.delete(id);
    if (!this.running.size) this.flushOutput();
    this.onChange();
  }
  closeAll() {
    for (const id of [...this.running.keys()]) this.close(id);
  }
}

export const createTerminals: TerminalFactory = (onOutput, onChange) =>
  new Terminals(onOutput, onChange);
