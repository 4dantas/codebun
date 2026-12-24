import { createOverviewReads } from "./overview-reads";
import { AsyncLocalStorage } from "node:async_hooks";
import { normalize } from "node:path";
import type { HostContext } from "../api/host";
import type { Notices } from "./shared";
import type { Guards } from "./guards";

export const maxOutputLength = 1 << 20;

export const plainDiffArgs = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
];

export const patchFormatArgs = [
  ...plainDiffArgs,
  "--binary",
  "--find-renames",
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
  "check-attr",
];

export class GitOutputTooLarge extends Error {}

class GitCommandError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

interface CommandOptions {
  env?: Record<string, string>;
  input?: string;
  progress?: boolean;
  outputLimit?: number;
  requireOutput?: boolean;
}

export function createCommands(
  context: HostContext<Notices>,
  { messages }: Guards,
) {
  type Access = ReturnType<NonNullable<typeof context.githubAccess>>;
  const requestFolder = new AsyncLocalStorage<{ folder: string; access?: Access; root?: Promise<string> }>();
  const overview = createOverviewReads(context, () => requestFolder.getStore()?.access?.gitEnvironment);
  const cwd = () => requestFolder.getStore()!.folder;
  const commandEnvironment = async (command: string[]) => {
    const access = requestFolder.getStore()?.access;
    if (!access) return {};
    if (command[0] === "git") return access.gitEnvironment;
    if (command[0] !== "gh") return {};
    if (access.isDisabled) throw new Error(messages().githubDisabled);
    if (!access.apiEnvironment || command[1] === "--version") return {};
    try {
      return { ...access.gitEnvironment, ...await access.apiEnvironment() };
    } catch {
      throw new Error(messages().githubUnavailable);
    }
  };
  const exec = async (
    command: string[],
    allowedCodes = [0],
    options: CommandOptions = {},
  ) => {
    const environment = await commandEnvironment(command);
    const result = await overview.read(command, () => context.exec(command, {
      cwd: cwd(),
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...environment, ...options.env },
      input: options.input,
      onOutput: options.progress
        ? (stream, text) =>
            context.emit("output", { root: cwd(), stream, text })
        : undefined,
    }));
    const isMissingOutput = options.requireOutput && !result.stdout.trim();
    if (!allowedCodes.includes(result.code) || isMissingOutput)
      throw new GitCommandError(
        result.code,
        result.stderr.trim() ||
          result.stdout.trim() ||
          messages().commandFailed,
      );
    if (options.outputLimit !== undefined)
      return result.stdout.slice(0, options.outputLimit);
    if (result.stdout.length >= maxOutputLength)
      throw new GitOutputTooLarge(messages().resultTooLarge);
    return result.stdout;
  };

  const probeRoot = () => {
    const request = requestFolder.getStore()!;
    const path = exec(["git", "rev-parse", "--show-toplevel"], [0], { env: { LC_ALL: "C" } })
      .then((output) => normalize(output.replace(/\r?\n$/, "")))
      .catch((error) => {
        if (request.root === path) request.root = undefined;
        throw error;
      });
    request.root = path;
    return path;
  };

  const root = () => requestFolder.getStore()?.root ?? probeRoot();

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
    overview,
    runInFolder: <T>(folder: string, work: () => T) =>
      requestFolder.run({ folder, access: context.githubAccess?.(folder) }, work),
    exec,
    root,
    discoverRoot: () => probeRoot().catch((error: unknown) => {
      if (error instanceof GitCommandError && error.code === 128 &&
          error.message.startsWith("fatal: not a git repository"))
        return undefined;
      throw error;
    }),
    git,
    gitIn,
    gh: (args: string[], allowedCodes?: number[], options?: CommandOptions) =>
      exec(["gh", ...args], allowedCodes, options),
  };
}

export type Commands = ReturnType<typeof createCommands>;
