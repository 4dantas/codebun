import { createHash } from "node:crypto";
import { t } from "../../i18n/core";
import { voiceNumberFromEnv } from "./voice-process";

export type VoiceFile = {
  url: string;
  bytes: number;
  maxBytes?: number;
  sha256: string;
};

type ArchiveWriter = ReturnType<ReturnType<typeof Bun.file>["writer"]>;

export async function downloadVoiceFile(
  part: VoiceFile,
  archivePath: string,
  reportBytes: (bytes: number) => void,
  { signal }: { signal?: AbortSignal } = {},
) {
  const downloadAbort = new AbortController();
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let archiveWriter: ArchiveWriter | undefined;
  const resetStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(
      () => downloadAbort.abort(),
      voiceNumberFromEnv("CODEBUN_VOICE_STALL_MS", 60_000),
    );
  };
  try {
    resetStallTimer();
    const cancellation = signal
      ? AbortSignal.any([signal, downloadAbort.signal])
      : downloadAbort.signal;
    cancellation.throwIfAborted();
    const response = await fetch(part.url, { signal: cancellation });
    if (!response.ok || !response.body)
      throw new Error(t("voice.downloadFailed", { status: response.status }));
    const checksum = createHash("sha256");
    let received = 0;
    archiveWriter = Bun.file(archivePath).writer();
    const downloadReader = response.body.getReader();
    for (;;) {
      const { done: isComplete, value: chunk } = await downloadReader.read();
      if (isComplete) break;
      resetStallTimer();
      received += chunk.length;
      if (part.maxBytes && received > part.maxBytes)
        throw new Error(t("voice.downloadCorrupt"));
      checksum.update(chunk);
      await archiveWriter.write(chunk);
      reportBytes(chunk.length);
    }
    clearTimeout(stallTimer);
    await archiveWriter.end();
    archiveWriter = undefined;
    if (checksum.digest("hex") !== part.sha256)
      throw new Error(t("voice.downloadCorrupt"));
  } catch (error) {
    throw downloadAbort.signal.aborted
      ? new Error(t("voice.downloadFailed", { status: "timeout" }))
      : error;
  } finally {
    clearTimeout(stallTimer);
    await Promise.resolve(archiveWriter?.end()).catch(() => {});
  }
}
