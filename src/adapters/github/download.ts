export const githubApiOrigin = "https://api.github.com";
export const githubSource = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)([A-Za-z0-9._-]{1,100})$/;
const REQUEST_TIMEOUT_MS = 15_000;

export async function downloadBytes(url: string, maxBytes: number, signal: AbortSignal, accept = "*/*") {
  const response = await fetch(url, {
    headers: { accept, "user-agent": "codebun" },
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`GitHub download failed with HTTP ${response.status}: ${url}`);
  }
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    receivedBytes += chunk.byteLength;
    if (receivedBytes > maxBytes) {
      await reader.cancel();
      throw new Error(`GitHub download is too large, exceeds byte limit: ${url}`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
