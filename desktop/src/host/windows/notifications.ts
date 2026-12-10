import { namedTool } from "../../../../src/adapters/process/process-name";

export interface SystemNotification {
  title: string;
  body: string;
}

export interface NotifyOptions {
  activate?: () => void;
  action?: string;
  fallback?: (notification: SystemNotification) => void;
  command?: string | null;
  signal?: AbortSignal;
}

export function sendNotification(
  notification: SystemNotification,
  options: NotifyOptions = {},
): Promise<void> {
  if (options.signal?.aborted) return Promise.resolve();
  const executable =
    options.command !== undefined
      ? options.command
      : process.platform === "linux"
        ? Bun.which("notify-send")
        : null;
  if (!executable) {
    try {
      options.fallback?.(notification);
    } catch {}
    return Promise.resolve();
  }
  try {
    const child = Bun.spawn({
      ...namedTool("codebun-notify", [
        executable,
        "--app-name=CodeBun",
        "--icon=codebun",
        "--hint=string:desktop-entry:codebun",
        `--action=default=${options.action ?? "CodeBun"}`,
        "--",
        notification.title,
        notification.body,
      ]),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      signal: options.signal,
    });
    child.unref();
    return Promise.all([new Response(child.stdout).text(), child.exited]).then(
      ([selectedAction]) => {
        if (!options.signal?.aborted && selectedAction.trim() === "default") {
          try {
            options.activate?.();
          } catch {}
        }
      },
      () => {},
    );
  } catch {
    try {
      options.fallback?.(notification);
    } catch {}
    return Promise.resolve();
  }
}
