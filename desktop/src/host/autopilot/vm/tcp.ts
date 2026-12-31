import { connect, type Socket } from "node:net";
import type { GuestStreamTarget } from "../../../contracts/autopilot-channel";
import type { ChannelStream } from "./channel-stream";
import type { AutopilotNetworkPolicy, TcpAddress } from "./network-policy";

const MAX_TCP_CONNECTIONS = 128;
const TCP_CONNECT_TIMEOUT_MS = 8000;
const TCP_IDLE_TIMEOUT_MS = 120_000;

export type ConnectTcp = (address: TcpAddress, signal: AbortSignal) => Promise<Socket>;

export function connectTcp(address: TcpAddress, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: address.address,
      family: address.family,
      port: address.port,
      allowHalfOpen: true,
      autoSelectFamily: false,
      signal,
    });
    socket.on("error", reject);
    socket.once("connect", () => resolve(socket));
  });
}

async function connectFirstAddress(addresses: TcpAddress[], connectAddress: ConnectTcp, signal: AbortSignal) {
  for (const address of addresses) {
    signal.throwIfAborted();
    const attempt = new AbortController();
    const attemptSignal = AbortSignal.any([signal, attempt.signal]);
    const deadline = setTimeout(() => attempt.abort(), TCP_CONNECT_TIMEOUT_MS);
    try {
      return await connectAddress(address, attemptSignal);
    } catch {
      continue;
    } finally {
      clearTimeout(deadline);
    }
  }
  throw new Error("No permitted TCP connection");
}

async function writeToSocket(socket: Socket, stream: ChannelStream) {
  for await (const chunk of stream.read()) {
    await new Promise<void>((resolve, reject) => {
      socket.write(chunk, (error) => error ? reject(error) : resolve());
    });
  }
  socket.end();
}

async function readFromSocket(socket: Socket, stream: ChannelStream) {
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) await stream.write(chunk);
  await stream.end();
}

async function exchangeTcp(socket: Socket, stream: ChannelStream) {
  const transportClosed = Promise.withResolvers<void>();
  socket.once("error", (error) => transportClosed.reject(error));
  socket.once("close", () => transportClosed.resolve());
  socket.setTimeout(TCP_IDLE_TIMEOUT_MS, () => socket.destroy(new Error("Autopiloto TCP connection timed out")));
  await stream.accept();
  const receiving = readFromSocket(socket, stream);
  const exchange = Promise.all([receiving, writeToSocket(socket, stream)]);
  const interruption = transportClosed.promise.then(async () => {
    await receiving;
    throw new Error("Autopiloto TCP connection closed before the exchange finished");
  });
  await Promise.race([exchange, interruption]);
  await transportClosed.promise;
}

export class AutopilotTcp {
  private activeConnections = 0;

  constructor(private readonly policy: AutopilotNetworkPolicy, private readonly connectAddress = connectTcp) {}

  async openTcp(stream: ChannelStream, target: GuestStreamTarget) {
    if (this.activeConnections >= MAX_TCP_CONNECTIONS) throw new Error("Autopiloto TCP connection limit reached");
    this.activeConnections++;
    let socket: Socket | undefined;
    const closeSocket = () => socket?.destroy();
    stream.aborted.addEventListener("abort", closeSocket, { once: true });
    try {
      const addresses = await this.policy.findAddresses(target, stream.aborted);
      socket = await connectFirstAddress(addresses, (address, signal) => this.openAddress(address, signal), stream.aborted);
      stream.aborted.throwIfAborted();
      if (addresses.some(({ address }) => address === "127.0.0.1" || address === "::1") &&
          !await this.policy.isLoopbackPortAllowed(target.port))
        throw new Error("CodeBun service port is reserved");
      await exchangeTcp(socket, stream);
    } finally {
      stream.aborted.removeEventListener("abort", closeSocket);
      closeSocket();
      this.activeConnections--;
    }
  }

  private async openAddress(address: TcpAddress, signal: AbortSignal) {
    if (!await this.policy.canDial(address)) throw new Error("Autopiloto connection is not allowed");
    signal.throwIfAborted();
    return this.connectAddress(address, signal);
  }
}
