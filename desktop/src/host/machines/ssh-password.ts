import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { credentialVault } from "../execution/executor-credentials";
import { defaultInterface } from "../native-interface";

export const sshVault = credentialVault("codebun.ssh");
const TICKET_LIFETIME_MS = 30_000;
const CLIENT_TIMEOUT_MS = 5_000;

export type SshDestination =
  | string
  | {
      address: string;
      profile?: string;
      readPassword?: () => Promise<string | null>;
    };

export function passwordReference(machineId: string, address: string) {
  return machineId + "/" + address;
}

export function destinationAddress(destination: SshDestination) {
  return typeof destination === "string" ? destination : destination.address;
}

export async function prepareAskpass(password: string) {
  const token = randomUUID();
  let available = true;
  const server = createServer((client) => {
    client.setTimeout(CLIENT_TIMEOUT_MS, () => client.destroy());
    client.on("error", () => client.destroy());
    let ticket = "";
    client.on("data", (chunk) => {
      ticket += chunk.toString();
      if (ticket.length < token.length) return;
      if (!available || ticket !== token) return client.destroy();
      client.end(password + "\n");
      close();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const endpoint = server.address();
  if (!endpoint || typeof endpoint === "string")
    throw new Error("Missing SSH password listener");
  const timeout = setTimeout(close, TICKET_LIFETIME_MS);
  function close() {
    if (!available) return;
    available = false;
    password = "";
    clearTimeout(timeout);
    server.close();
  }
  return {
    environment: {
      SSH_ASKPASS: defaultInterface().command[0]!,
      SSH_ASKPASS_REQUIRE: "force",
      CODEBUN_SSH_ASKPASS: endpoint.port + "/" + token,
    },
    close,
  };
}
