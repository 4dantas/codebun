import type { MachineConnection } from "../../contracts/machines";
import { isIPv6 } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";

const SSH_ADDRESS =
  /^(?:([a-z0-9_][a-z0-9_.-]{0,63})@)?([a-z0-9_][a-z0-9_.-]{0,252}|\[[a-f0-9:]+\])(?::([1-9]\d{0,4}))?$/i;
const MAX_PORT = 65535;

export function parseSshAddress(address: string) {
  const parsed = SSH_ADDRESS.exec(address);
  if (!parsed) return;
  const [, user, host, port] = parsed;
  if (port && Number(port) > MAX_PORT) return;
  const hostname = host!.replace(/^\[|\]$/g, "");
  if (host!.startsWith("[") && !isIPv6(hostname)) return;
  return { destination: user ? user + "@" + hostname : hostname, port };
}

export async function sshAliases(path = join(homedir(), ".ssh", "config")) {
  const config = await readFile(path, "utf8").catch(() => "");
  const names = new Set<string>();
  for (const line of config.split(/\r?\n/)) {
    const hosts = /^\s*Host(?:\s+|\s*=\s*)([^#]+)/i.exec(line)?.[1];
    if (!hosts) continue;
    for (const alias of hosts.trim().split(/\s+/))
      if (/^[a-z0-9_][a-z0-9_.-]*$/i.test(alias) && parseSshAddress(alias))
        names.add(alias);
  }
  return [...names].sort();
}

export function connectionAddress(input: MachineConnection) {
  const entered = input.address.trim();
  const host = /^ssh:\/\//i.test(entered)
    ? entered.slice("ssh://".length).replace(/\/$/, "")
    : entered;
  const user = input.user?.trim();
  const port = input.port?.trim();
  const hostname = isIPv6(host) ? `[${host}]` : host;
  if (user && !/^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(user)) return;
  if (port && !/^[1-9]\d{0,4}$/.test(port)) return;
  const address =
    (user ? user + "@" : "") + hostname + (port ? ":" + port : "");
  if (parseSshAddress(address)) return address;
}
