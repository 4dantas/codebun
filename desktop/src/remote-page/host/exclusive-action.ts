import { useRef, useState } from "react";

export function useExclusiveAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isRunning = useRef(false);
  const run = async (action: () => Promise<unknown>) => {
    if (isRunning.current) return false;
    isRunning.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    } finally {
      isRunning.current = false;
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export type ExclusiveAction = ReturnType<typeof useExclusiveAction>;
export type RunAction = ExclusiveAction["run"];
