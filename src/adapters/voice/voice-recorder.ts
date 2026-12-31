import { t } from "../../i18n/core";
import { namedTool } from "../process/process-name";
import {
  findVoiceExecutable,
  spawnVoiceProcess,
  type ChildProcess,
} from "./voice-process";
import { PCM_SAMPLE_RATE } from "./voice-pcm";

export function recorderCommands(): string[][] {
  const rate = String(PCM_SAMPLE_RATE);
  const isMac = process.platform === "darwin";
  return [
    [
      "pw-record",
      "--rate",
      rate,
      "--channels",
      "1",
      "--format",
      "s16",
      "--raw",
      "-",
    ],
    ["parecord", "--raw", "--rate", rate, "--channels", "1", "--format=s16le"],
    ...(!isMac && process.platform !== "win32"
      ? [
          [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "pulse",
            "-i",
            "default",
            "-ar",
            rate,
            "-ac",
            "1",
            "-f",
            "s16le",
            "-",
          ],
        ]
      : []),
    ["arecord", "-q", "-f", "S16_LE", "-r", rate, "-c", "1", "-t", "raw"],
    [
      "rec",
      "-q",
      "-r",
      rate,
      "-c",
      "1",
      "-b",
      "16",
      "-e",
      "signed-integer",
      "-t",
      "raw",
      "-",
    ],
    ...(!isMac
      ? []
      : [
          [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "avfoundation",
            "-i",
            ":default",
            "-ar",
            rate,
            "-ac",
            "1",
            "-f",
            "s16le",
            "-",
          ],
        ]),
  ].filter(([name]) => findVoiceExecutable(name!));
}

async function waitForRecorderSamples(
  recorder: ChildProcess,
  reportError: (message: string) => void,
) {
  return new Promise<boolean>((resolve) => {
    const finishProbe = (hasSamples: boolean) => {
      clearTimeout(probeTimeout);
      recorder.stdout!.off("readable", checkSamples);
      recorder.off("close", closeProbe);
      resolve(hasSamples);
    };
    const checkSamples = () => finishProbe(recorder.stdout!.readableLength > 0);
    const closeProbe = () => finishProbe(false);
    const probeTimeout = setTimeout(closeProbe, 2000);
    recorder.stdout!.once("readable", checkSamples);
    recorder.once("close", closeProbe);
    recorder.once("error", (error) => {
      reportError(error.message);
      finishProbe(false);
    });
  });
}

export async function openRecorder() {
  const commands = recorderCommands();
  let detail = "";
  for (const [executableName, ...argumentsList] of commands) {
    const { cmd, argv0 } = namedTool("codebun-record", [
      executableName!,
      ...argumentsList,
    ]);
    const recorder = spawnVoiceProcess(cmd[0]!, cmd.slice(1), {
      argv0,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let diagnostics = "";
    recorder.stderr!.on("data", (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-1000);
    });
    const hasSamples = await waitForRecorderSamples(recorder, (message) => {
      diagnostics = message;
    });
    if (hasSamples && recorder.exitCode === null) return recorder;
    recorder.kill();
    detail = `${executableName}: ${diagnostics.trim().split("\n").at(-1) || t("voice.noSamples")}`;
  }
  throw new Error(
    commands.length
      ? t("voice.captureFailed", { detail })
      : t("voice.noRecorder"),
  );
}
