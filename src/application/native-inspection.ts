import type { NativeResource, NativeSession } from "../domain/types";

const nativeInspectionTimeoutMs = 400;

export async function inspectNativeResource(
  session: NativeSession | undefined,
  kind: NativeResource["kind"],
) {
  if (!session?.inspect) return undefined;
  const abort = new AbortController();
  try {
    return await Promise.race([
      session.inspect(kind),
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, nativeInspectionTimeoutMs);
        abort.signal.addEventListener("abort", () => clearTimeout(timer));
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    abort.abort();
  }
}
