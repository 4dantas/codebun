import { createHash } from "node:crypto";
import { open, rm } from "node:fs/promises";

export interface VerifiedDownloadRequest {
  url: string;
  destination: string;
  sha256?: string;
  maxBytes: number;
  signal: AbortSignal;
  fetch?: typeof fetch;
}

export class DownloadVerificationError extends Error {}

export async function downloadVerified(request: VerifiedDownloadRequest): Promise<string> {
  const get = request.fetch ?? fetch;
  const response = await get(request.url, { signal: request.signal });
  if (!response.ok || !response.body)
    throw new DownloadVerificationError(`HTTP ${response.status}: ${request.url}`);
  const file = await open(request.destination, "wx", 0o600);
  const hash = createHash("sha256");
  let received = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      request.signal.throwIfAborted();
      received += chunk.byteLength;
      if (received > request.maxBytes)
        throw new DownloadVerificationError(`Download exceeds ${request.maxBytes} bytes`);
      hash.update(chunk);
      await file.writeFile(chunk);
    }
  } catch (error) {
    await file.close();
    await rm(request.destination, { force: true });
    throw error;
  }
  await file.close();
  const actual = hash.digest("hex");
  if (request.sha256 && actual !== request.sha256.toLowerCase()) {
    await rm(request.destination, { force: true });
    throw new DownloadVerificationError(`SHA-256 ${request.sha256} ≠ ${actual}`);
  }
  return actual;
}
