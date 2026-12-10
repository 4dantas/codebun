import { t } from "../../i18n/core";
import { createConnection } from "node:net";

export async function controlRequest(
  method: string,
  params: unknown,
  timeoutMs = 30000,
) {
  const socketPath = process.env.CODEBUN_CONTROL_SOCKET,
    token = process.env.CODEBUN_CONTROL_TOKEN;
  if (!socketPath || !token) throw new Error(t("control.needsSession"));
  return new Promise<any>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const decoder = new TextDecoder();
    let received = "";
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      outcome();
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(
            () =>
              settle(() => {
                socket.destroy();
                reject(new Error(t("control.noResponse")));
              }),
            timeoutMs,
          )
        : undefined;
    socket.on("connect", () =>
      socket.write(JSON.stringify({ token, method, params }) + "\n"),
    );
    socket.on("data", (chunk) => {
      received +=
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      if (!received.includes("\n")) return;
      settle(() => {
        socket.end();
        try {
          const reply = JSON.parse(received.split("\n")[0]!);
          if (reply.error) reject(new Error(reply.error));
          else resolve(reply.result);
        } catch (error) {
          reject(error);
        }
      });
    });
    socket.on("error", (error) => settle(() => reject(error)));
    socket.on("end", () =>
      settle(() => reject(new Error(t("control.closedWithoutReply")))),
    );
  });
}
