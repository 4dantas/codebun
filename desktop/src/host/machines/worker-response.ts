import { remoteFailure } from "./failure";

export async function workerResponse(
  response: Response,
  limit: number,
): Promise<unknown> {
  if (!response.body)
    throw new Error(`Worker request failed (HTTP ${response.status})`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    total += chunk.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("Worker response too large");
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (failure) {
    if (!response.ok)
      throw new Error(`Worker request failed (HTTP ${response.status})`);
    throw failure;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    body.error === true
  )
    throw remoteFailure(body);
  if (!response.ok)
    throw new Error(`Worker request failed (HTTP ${response.status})`);
  return body;
}
