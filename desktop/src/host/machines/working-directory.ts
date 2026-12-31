import { realpath, stat } from "node:fs/promises";
import { toolFailureDetail } from "../../../../src/domain/tool-diagnostics";
import { run } from "../../../../src/adapters/process/process";
import { isRemoteDirectory } from "../../../../src/domain/execution-settings";
import type { MachineRequest } from "./requests";

type DirectoryRequest = Extract<MachineRequest, { action: "workInDirectory" }>;
const DIRECTORY_TIMEOUT_MS = 30 * 60_000;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

function agentCommand({ engine, readOnly }: DirectoryRequest) {
  if (engine === "codex")
    return [
      "codex",
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "--sandbox",
      readOnly ? "read-only" : "danger-full-access",
      "-",
    ];
  if (engine === "claude")
    return [
      "claude",
      "--print",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--permission-prompts",
      "none",
      "--permission-mode",
      readOnly ? "plan" : "acceptEdits",
      "--tools",
      readOnly ? "Read,Glob,Grep" : "Read,Glob,Grep,Edit,Write,Bash",
      ...(readOnly ? [] : ["--allowedTools", "Bash"]),
    ];
  if (engine === "opencode" && !readOnly)
    return ["opencode", "run", "--standalone"];
}

async function resolveWorkingDirectory(directory: string) {
  if (!isRemoteDirectory(directory)) return;
  const cwd = await realpath(directory).catch(() => undefined);
  if (cwd && cwd === directory && (await stat(cwd)).isDirectory()) return cwd;
}

function resolveAgentCommand(request: DirectoryRequest) {
  const command = agentCommand(request);
  const executable =
    command && Bun.which(command[0]!, { PATH: process.env.PATH });
  if (command && executable) return [executable, ...command.slice(1)];
}

interface DirectoryReply {
  problem?: string;
  exitCode?: number | null;
  detail?: string;
  text?: string;
}

export async function workInDirectory(
  request: DirectoryRequest,
  signal: AbortSignal,
): Promise<DirectoryReply> {
  const cwd = await resolveWorkingDirectory(request.directory);
  if (!cwd) return { problem: "directory" };
  const command = resolveAgentCommand(request);
  if (!command) return { problem: "agent" };
  const reply = await run(command, {
    cwd,
    input: request.prompt,
    signal,
    timeoutMs: DIRECTORY_TIMEOUT_MS,
    maxOutput: MAX_ANSWER_BYTES,
  });
  return describeAgentRun(reply);
}

function describeAgentRun(reply: Awaited<ReturnType<typeof run>>): DirectoryReply {
  if (reply.timedOut) return { problem: "timeout" };
  if (reply.truncated) return { problem: "output" };
  if (reply.code !== 0)
    return {
      problem: "command",
      exitCode: reply.code,
      detail: toolFailureDetail(reply.stderr)?.slice(-500),
    };
  return { text: reply.stdout.toString().trimEnd() };
}
