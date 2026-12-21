import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubCommands } from "../src/host/commands/github-commands";
import type { HostCommandsContext } from "../src/host/ports/host-command-context";
import type { TerminalSpec } from "../src/host/ports/host-ports";
import type { DesktopSession } from "../src/host/ports/session-port";
import type { TerminalInfo } from "../src/contracts/protocol";

const originalPath = process.env.PATH;
let directory: string;
let activeLogin: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "github-connect-"));
  activeLogin = join(directory, "active");
  await writeFile(activeLogin, "personal");
  await writeFile(join(directory, "gh"), `#!/bin/sh
active=$(cat "${activeLogin}")
case "$1 $2" in
  "auth status") sed "s/\\"$active\\"/\\"$active\\",\\"active\\":true/" <<'JSON'
{"hosts":{"github.com":[{"state":"success","login":"personal"},{"state":"success","login":"work"}]}}
JSON
  ;;
  "auth switch") printf %s "$6" > "${activeLogin}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  process.env.PATH = directory + ":" + originalPath;
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await rm(directory, { recursive: true, force: true });
});

function connectWith(exitCode: number) {
  const toasts: string[] = [];
  const opened: TerminalSpec[] = [];
  const terminals: TerminalInfo[] = [];
  const background: Promise<unknown>[] = [];
  const login = Promise.withResolvers<number>();
  const context = {
    locale: "en",
    terminals: {
      list: () => terminals,
      open: (spec: TerminalSpec) => {
        opened.push(spec);
        const terminal: TerminalInfo = { id: String(opened.length), title: spec.title, kind: spec.kind };
        terminals.push(terminal);
        return { terminal, exited: login.promise };
      },
    },
    guarded: (_: string, work: () => unknown) => background.push(Promise.resolve(work())),
    toast: (_: string, text: string) => toasts.push(text),
  } as unknown as HostCommandsContext<DesktopSession>;
  const finishLogin = async () => {
    await writeFile(activeLogin, "work");
    login.resolve(exitCode);
    await Promise.all(background);
  };
  return { commands: githubCommands(context), opened, toasts, finishLogin };
}

test("connecting an account opens one login terminal and gives the active account back", async () => {
  const { commands, opened, toasts, finishLogin } = connectWith(0);
  const terminal = await commands.githubLogin();
  expect(await commands.githubLogin()).toBe(terminal);
  expect(opened.map((spec) => [spec.command[0], spec.kind])).toEqual([["gh", "login"]]);
  await finishLogin();
  expect(await readFile(activeLogin, "utf8")).toBe("personal");
  expect(toasts).toEqual(["@work login complete"]);
});

test("a login that ends with an error still gives the active account back, without announcing success", async () => {
  const { commands, toasts, finishLogin } = connectWith(1);
  await commands.githubLogin();
  await finishLogin();
  expect(await readFile(activeLogin, "utf8")).toBe("personal");
  expect(toasts).toEqual([]);
});
