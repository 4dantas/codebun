export interface AutopilotClock {
  now(): number;
  after(milliseconds: number, callback: () => void): () => void;
}

export const autopilotClock: AutopilotClock = {
  now: Date.now,
  after: (milliseconds, callback) => {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  },
};

export function waitForTime(clock: AutopilotClock, milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = clock.after(milliseconds, () => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
    const abort = () => {
      cancel();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function untilStopped<Value>(signal: AbortSignal, operation: Promise<Value>) {
  return new Promise<Value>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    operation.then(
      (response) => { signal.removeEventListener("abort", abort); resolve(response); },
      (failure) => { signal.removeEventListener("abort", abort); reject(failure); },
    );
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}
