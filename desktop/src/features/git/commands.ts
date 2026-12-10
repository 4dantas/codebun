import { AsyncLocalStorage } from "node:async_hooks";
import type { HostContext } from "../api/host";
import type { Notices } from "./shared";
import type { Guards } from "./guards";

const maxOutputLength = 1 << 20;

export const plainDiffArgs = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
];

export const patchFormatArgs = [
  ...plainDiffArgs,
  "--binary",
  "--unified=3",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const pathspecSubcommands = [
  "add",
  "restore",
  "rm",
  "diff",
  "show",
  "log",
  "blame",
  "ls-files",
];

interface CommandOptions {
  input?: string;
  progress?: boolean;
  outputLimit?: number;
}

export function createCommands(
  context: HostContext<Notices>,
  { messages, fail }: Guards,
) {
  const requestFolder = new AsyncLocalStorage<string>();
  const cwd = () => requestFolder.getStore()!;
  const exec = async (
    command: string[],
    allowedCodes = [0],
    options: CommandOptions = {},
  ) => {
    const result = await context.exec(command, {
      cwd: cwd(),
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      input: options.input,
      onOutput: options.progress
        ? (stream, text) =>
            context.emit("output", { root: cwd(), stream, text })
        : undefined,
    });
    if (!allowedCodes.includes(result.code))
      throw new Error(
        result.stderr.trim() ||
          result.stdout.trim() ||
          messages().commandFailed,
      );
    if (options.outputLimit !== undefined)
      return result.stdout.slice(0, options.outputLimit);
    if (result.stdout.length >= maxOutputLength) fail("resultTooLarge");
    return result.stdout;
  };

  let cachedRoot: { cwd: string; path: Promise<string> } | undefined;
  const root = () => {
    const folder = cwd();
    if (cachedRoot?.cwd !== folder)
      cachedRoot = {
        cwd: folder,
        path: exec(["git", "rev-parse", "--show-toplevel"])
          .then((output) => output.replace(/\r?\n$/, ""))
          .catch((error) => {
            if (cachedRoot?.cwd === folder) cachedRoot = undefined;
            throw error;
          }),
      };
    return cachedRoot.path;
  };

  const git = async (
    args: string[],
    allowedCodes?: number[],
    options?: CommandOptions,
  ) => {
    const literalPathspecs = pathspecSubcommands.includes(args[0]!)
      ? ["--literal-pathspecs"]
      : [];
    return exec(
      ["git", ...literalPathspecs, "-C", await root(), ...args],
      allowedCodes,
      options,
    );
  };

  const gitIn = (folder: string, args: string[], allowedCodes?: number[]) =>
    exec(["git", "--literal-pathspecs", "-C", folder, ...args], allowedCodes);

  return {
    cwd,
    runInFolder: <T>(folder: string, work: () => T) =>
      requestFolder.run(folder, work),
    exec,
    root,
    git,
    gitIn,
    gh: (args: string[], allowedCodes?: number[]) =>
      exec(["gh", ...args], allowedCodes),
  };
}

export type Commands = ReturnType<typeof createCommands>;
