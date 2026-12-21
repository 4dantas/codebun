import { spawn, type ChildProcess } from "node:child_process";
import { availableParallelism } from "node:os";
import { t } from "../../i18n/core";
import { namedTool } from "../process/process-name";

export {
  spawn as spawnVoiceProcess,
  type ChildProcess,
} from "node:child_process";

export const findVoiceExecutable = (name: string) =>
  Bun.which(name, { PATH: process.env.PATH });
export const voiceNumberFromEnv = (name: string, fallback: number) =>
  Number(process.env[name]) || fallback;
export const voiceWorkerThreads = Math.max(
  1,
  Math.min(4, availableParallelism() >> 1),
);

interface VoiceCommandOptions {
  shell?: boolean;
  timeoutMs?: number;
  started?: (child: ChildProcess) => void;
}
export const runVoiceCommand = (
  commandArguments: string[],
  { shell = false, started, timeoutMs }: VoiceCommandOptions = {},
) =>
  new Promise<string>((resolve, reject) => {
    const processLabel =
      commandArguments[0]!.includes("sherpa-onnx-offline-tts")
        ? "codebun-tts"
        : commandArguments[0]!.includes("sherpa-onnx-offline")
          ? "codebun-stt"
          : "codebun-audio";
    const command = shell
      ? { cmd: commandArguments, argv0: undefined }
      : namedTool(processLabel, commandArguments);
    const child = spawn(command.cmd[0]!, command.cmd.slice(1), {
      shell,
      timeout: timeoutMs,
      argv0: command.argv0,
      stdio: ["ignore", "pipe", "pipe"],
    });
    started?.(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(stdout)
        : reject(
            new Error(
              stderr.trim().split("\n").at(-1) ||
                t("voice.exit", { code: code ?? "?" }),
            ),
          ),
    );
  });

interface VoiceWorker {
  child: ChildProcess;
  pendingReplies: ReturnType<typeof Promise.withResolvers<string>>[];
  idleTimer?: ReturnType<typeof setTimeout>;
  isHeld?: boolean;
  kokoroRoot?: string;
}

export interface AudioWorkers {
  recognizer?: VoiceWorker;
  speech?: VoiceWorker;
}
export const defaultWorkers: AudioWorkers = {};

export const voiceWorkerEnvironment = () => ({
  ...process.env,
  BUN_BE_BUN: "1",
});

export const encodeCString = (text: string) => Buffer.from(text + "\0");
