import { t } from "../../i18n/core";
import { createConnection, type Socket } from "node:net";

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
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      outcome();
    };
    const abandon = () => {
      socket.destroy();
      reject(new Error(t("control.noResponse")));
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(() => settle(abandon), timeoutMs)
        : undefined;
    socket.on("connect", () =>
      socket.write(JSON.stringify({ token, method, params }) + "\n"),
    );
    onReplyLine(socket, (line) =>
      settle(() => {
        socket.end();
        try {
          resolve(replyResult(line));
        } catch (error) {
          reject(error);
        }
      }),
    );
    socket.on("error", (error) => settle(() => reject(error)));
    socket.on("end", () =>
      settle(() => reject(new Error(t("control.closedWithoutReply")))),
    );
  });
}

function onReplyLine(socket: Socket, receive: (line: string) => void) {
  const decoder = new TextDecoder();
  let received = "";
  socket.on("data", (chunk) => {
    received +=
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });
    if (received.includes("\n")) receive(received.split("\n")[0]!);
  });
}

function replyResult(line: string) {
  const reply = JSON.parse(line);
  if (reply.error) throw new Error(reply.error);
  return reply.result;
}
