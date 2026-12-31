export async function beforeDeadline<Outcome>(
  operation: Promise<Outcome>,
  timeoutMs: number,
  message: string,
  signal?: AbortSignal,
): Promise<Outcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal?.reason);
  try {
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => interrupted.reject(new Error(message)), timeoutMs);
    return await Promise.race([operation, interrupted.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
