import { t } from "../i18n/core";

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs = 15000,
  timeoutError = () => new Error(t("settings.timeout")),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
