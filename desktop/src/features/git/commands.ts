import { createOverviewReads } from "./overview-reads";
import { AsyncLocalStorage } from "node:async_hooks";
import { normalize } from "node:path";
import { GitHubAccessError, type HostContext } from "../api/host";
import type { Notices } from "./shared";
import type { Guards } from "./guards";

type CommandReply = ReturnType<HostContext["exec"]>;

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

const signInRequiredCode = 4;

interface CommandOptions {
  env?: Record<string, string>;
  input?: string;
  progress?: boolean;
  outputLimit?: number;
  requireOutput?: boolean;
}

type Access = ReturnType<NonNullable<HostContext<Notices>["githubAccess"]>>;

interface RequestFolder {
  folder: string;
  access?: Access;
  root?: Promise<string>;
}

interface CommandRunner {
  context: HostContext<Notices>;
  messages: Guards["messages"];
  requestFolder: AsyncLocalStorage<RequestFolder>;
  overview: ReturnType<typeof createOverviewReads>;
}

interface Invocation {
  command: string[];
  allowedCodes: number[];
  options: CommandOptions;
}

async function apiEnvironmentOf({ messages }: CommandRunner, access: Access) {
  try {
    return { ...access.gitEnvironment, ...await access.apiEnvironment!() };
  } catch (error) {
    throw error instanceof GitHubAccessError ? error : new Error(messages().githubUnavailable);
  }
}

async function commandEnvironment(runner: CommandRunner, command: string[]) {
  const access = runner.requestFolder.getStore()?.access;
  if (!access) return {};
  if (command[0] === "git") return access.gitEnvironment;
  if (command[0] !== "gh") return {};
  if (access.isDisabled) throw new Error(runner.messages().githubDisabled);
  if (!access.apiEnvironment || command[1] === "--version") return {};
  return apiEnvironmentOf(runner, access);
}

async function readCommandReply(runner: CommandRunner, { command, options }: Invocation) {
  const { context, overview } = runner;
  const cwd = () => runner.requestFolder.getStore()!.folder;
  const environment = await commandEnvironment(runner, command);
  return overview.read(command, () => context.exec(command, {
    cwd: cwd(),
    timeoutMs: 120_000,
    env: { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...environment, ...options.env },
    input: options.input,
    onOutput: options.progress
      ? (stream, text) =>
          context.emit("output", { root: cwd(), stream, text })
      : undefined,
  }));
}

type CommandResult = Awaited<CommandReply>;

function requireSuccess(
  { messages }: CommandRunner,
  { allowedCodes, options }: Invocation,
  result: CommandResult,
) {
  const isMissingOutput = options.requireOutput && !result.stdout.trim();
  if (!allowedCodes.includes(result.code) || isMissingOutput)
    throw new GitCommandError(
      result.code,
      result.stderr.trim() ||
        result.stdout.trim() ||
        messages().commandFailed,
    );
}

async function execute(runner: CommandRunner, invocation: Invocation) {
  const result = await readCommandReply(runner, invocation);
  requireSuccess(runner, invocation, result);
  const { outputLimit } = invocation.options;
  if (outputLimit !== undefined) return result.stdout.slice(0, outputLimit);
  if (result.stdout.length >= maxOutputLength)
    throw new GitOutputTooLarge(runner.messages().resultTooLarge);
  return result.stdout;
}

const isOutsideRepository = (error: unknown) =>
  error instanceof GitCommandError && error.code === 128 &&
  error.message.startsWith("fatal: not a git repository");

function probeRoot(runner: CommandRunner) {
  const request = runner.requestFolder.getStore()!;
  const path = execute(runner, {
    command: ["git", "rev-parse", "--show-toplevel"],
    allowedCodes: [0],
    options: { env: { LC_ALL: "C" } },
  })
    .then((output) => normalize(output.replace(/\r?\n$/, "")))
    .catch((error) => {
      if (request.root === path) request.root = undefined;
      throw error;
    });
  request.root = path;
  return path;
}

export function createCommands(
  context: HostContext<Notices>,
  { messages }: Guards,
) {
  const requestFolder = new AsyncLocalStorage<RequestFolder>();
  const overview = createOverviewReads(context, () => requestFolder.getStore()?.access?.gitEnvironment);
  const runner: CommandRunner = { context, messages, requestFolder, overview };
  const exec = (command: string[], allowedCodes = [0], options: CommandOptions = {}) =>
    execute(runner, { command, allowedCodes, options });
  const root = () => requestFolder.getStore()?.root ?? probeRoot(runner);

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

  const gh = (args: string[], allowedCodes?: number[], options?: CommandOptions) =>
    exec(["gh", ...args], allowedCodes, options).catch((error: unknown) => {
      if (error instanceof GitCommandError && error.code === signInRequiredCode)
        throw new Error(messages().githubSignInRequired);
      throw error;
    });

  return {
    cwd: () => requestFolder.getStore()!.folder,
    overview,
    runInFolder: <T>(folder: string, work: () => T) =>
      requestFolder.run({ folder, access: context.githubAccess?.(folder) }, work),
    exec,
    root,
    discoverRoot: () => probeRoot(runner).catch((error: unknown) => {
      if (isOutsideRepository(error)) return undefined;
      throw error;
    }),
    git,
    gitIn,
    gh,
  };
}

export type Commands = ReturnType<typeof createCommands>;
