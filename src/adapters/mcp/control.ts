import { disconnectPrivateServer, dropPrivateServers, forwardPrivateRequest } from "./private-relay";
import { clearPrivateApprovals } from "./private-approval";
import { canUseProjectPanel } from "./project-panel";
import { t } from "../../i18n/core";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import type { Coordinator, Actor } from "../../application/coordinator";
import { errorMessage } from "../../domain/types";
import { btwTools } from "../../application/btw";
import { runControlOperation } from "./control-operations";
import { clearMcpSecretReferences } from "./agent-mcp-secrets";

const MACOS_SOCKET_PATH_BYTES = 103;
const CONTROL_REQUEST_TIMEOUT_MS = 30_000;

export { controlRequest } from "./control-client";
export const attendantTools = [
  "get_context",
  "search_history",
  "list_agents",
  "spawn_agent",
  "wait_agent",
  "interrupt_agent",
  "ask_principal",
  "end_call",
];
export const taskCallTools = attendantTools.map((name) =>
  name === "ask_principal" ? "ask_delegate" : name,
);
function attendantRole(actor: Actor) {
  if (actor.sideQuestion) return "btw";
  return actor.callTarget ? "call-task" : "call";
}
function attendantAllowedTools(actor: Actor) {
  if (actor.sideQuestion) return btwTools;
  return actor.callTarget ? taskCallTools : attendantTools;
}
export class ControlServer {
  private directory = "";
  private server?: Server;
  private credentials = new Map<string, string>();
  private connections = new Set<Socket>();
  socket = "";
  constructor(
    private core: Coordinator,
    private invocation: { command: string; args: string[] },
  ) {}
  async start() {
    this.socket = await this.createAddress();
    this.server = createServer((socket) => this.serveConnection(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.socket, resolve);
    });
    if (this.directory) await chmod(this.socket, 0o600);
    this.core.bridgeFor = (actor: Actor) => this.bridgeFor(actor);
    this.core.codebunInvocation = this.invocation;
  }
  private async createAddress() {
    if (process.platform === "win32")
      return `\\\\.\\pipe\\codebun-control-${randomUUID()}`;
    const prefix = "codebun-";
    const socket = "control.sock";
    const temporaryDirectory = tmpdir();
    const proposedPath = join(temporaryDirectory, `${prefix}XXXXXX`, socket);
    const directory = process.platform === "darwin" && Buffer.byteLength(proposedPath) > MACOS_SOCKET_PATH_BYTES
      ? "/tmp"
      : temporaryDirectory;
    this.directory = await mkdtemp(join(directory, prefix));
    await chmod(this.directory, 0o700);
    return join(this.directory, socket);
  }
  private bridgeFor(actor: Actor) {
    const token = randomBytes(32).toString("hex");
    this.credentials.set(token, actor.id);
    return {
      ...this.invocation,
      args: [...this.invocation.args, "mcp-bridge"],
      env: {
        CODEBUN_CONTROL_SOCKET: this.socket,
        CODEBUN_CONTROL_TOKEN: token,
        CODEBUN_CONTROL_ENGINE: actor.engine,
        ...(canUseProjectPanel(this.core, actor.id) ? { CODEBUN_CONTROL_PROJECTS: "1" } : {}),
        ...(this.core.autopilot?.canUse(actor.id) ? { CODEBUN_CONTROL_AUTOPILOT: "1" } : {}),
        ...(this.core.computerControl?.canUse(actor.id) ? { CODEBUN_CONTROL_COMPUTER: "1" } : {}),
        ...(actor === this.core.attendant
          ? { CODEBUN_CONTROL_ROLE: attendantRole(actor) }
          : {}),
      },
    };
  }
  private serveConnection(socket: Socket) {
    this.connections.add(socket);
    socket.once("close", () => this.connections.delete(socket));
    const requestTimeout = process.platform === "win32"
      ? setTimeout(() => socket.destroy(), CONTROL_REQUEST_TIMEOUT_MS)
      : undefined;
    socket.once("close", () => clearTimeout(requestTimeout));
    const decoder = new TextDecoder();
    let received = "";
    socket.on("data", (chunk) => {
      received +=
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      if (received.length > 1024 * 1024) {
        socket.destroy();
        return;
      }
      const lineEnd = received.indexOf("\n");
      if (lineEnd < 0) return;
      clearTimeout(requestTimeout);
      const line = received.slice(0, lineEnd);
      received = "";
      void this.reply(socket, line);
    });
    socket.on("error", () => {});
  }
  private async reply(socket: Socket, line: string) {
    try {
      const request = JSON.parse(line);
      const actorId = this.credentials.get(request.token);
      if (!actorId) throw new Error(t("control.invalidCredential"));
      const result = await this.dispatch(
        actorId,
        request.method,
        request.params || {},
      );
      socket.end(JSON.stringify({ result }) + "\n");
    } catch (error) {
      socket.end(JSON.stringify({ error: errorMessage(error) }) + "\n");
    }
  }
  private async dispatch(actorId: string, method: string, params: any) {
    const actor = this.core.actor(actorId);
    if (
      actor === this.core.attendant &&
      !attendantAllowedTools(actor).includes(method)
    )
      throw new Error(t("control.unknownOperation"));
    if (method === "private_mcp_disconnect") return disconnectPrivateServer(actor, params.token, params.connectionId);
    if (method === "private_mcp_rpc") return await forwardPrivateRequest(actor, params.token, params.connectionId, params.request);
    return await runControlOperation(this.core, actorId, method, params);
  }
  async close() {
    this.credentials.clear();
    for (const actor of this.core.actors.values()) dropPrivateServers(actor);
    clearPrivateApprovals(this.core);
    for (const socket of this.connections) socket.destroy();
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
    if (this.directory)
      await rm(this.directory, { recursive: true, force: true });
    clearMcpSecretReferences(this.core);
  }
}
