import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { Resolver } from "node:dns/promises";
import type { GuestStreamTarget } from "../../../contracts/autopilot-channel";
import { Nat64Guard } from "./nat64";

const INTERNET_PORTS = new Set([80, 443, 8080, 8443]);
const DNS_TIMEOUT_MS = 3000;
const IPV4_EXCLUSIONS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3], ["168.63.129.16", 32],
] as const;
const IPV6_EXCLUSIONS = [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const;
const specialIPv4 = new BlockList();
const specialIPv6 = new BlockList();
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of IPV4_EXCLUSIONS) specialIPv4.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of IPV6_EXCLUSIONS) specialIPv6.addSubnet(network, prefix, "ipv6");

const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const localDomains = /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home\.arpa)$/i;

export type TcpAddress = { address: string; family: 4 | 6; port: number };
export type ResolveAddresses = (host: string, signal: AbortSignal) => Promise<string[]>;

export interface NetworkPolicyOptions {
  allowsInternet(): boolean;
  isCodeBunPort: (port: number) => boolean | Promise<boolean>;
  resolveAddresses?: ResolveAddresses;
  isHostAddress?: (address: string) => boolean;
  lookupNat64?: () => Promise<string[]>;
}

interface HostDns {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
  cancel(): void;
}

function acceptEmptyDnsAnswer(error: NodeJS.ErrnoException): string[] {
  if (error.code === "ENODATA") return [];
  throw error;
}

export async function resolveHostAddresses(
  host: string,
  signal: AbortSignal,
  resolver: HostDns = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 }),
) {
  signal.throwIfAborted();
  const cancelLookup = () => resolver.cancel();
  signal.addEventListener("abort", cancelLookup, { once: true });
  try {
    const hostname = `${host}.`;
    const [ipv4, ipv6] = await Promise.allSettled([
      resolver.resolve4(hostname).catch(acceptEmptyDnsAnswer),
      resolver.resolve6(hostname).catch(acceptEmptyDnsAnswer),
    ]);
    signal.throwIfAborted();
    if (ipv4.status === "rejected" && ipv6.status === "rejected") throw ipv4.reason;
    return [...(ipv4.status === "fulfilled" ? ipv4.value : []), ...(ipv6.status === "fulfilled" ? ipv6.value : [])];
  } finally {
    signal.removeEventListener("abort", cancelLookup);
  }
}

function isOnLocalNetwork(address: string) {
  const family = isIP(address) === 4 ? "ipv4" : "ipv6";
  const assignedAddresses = new BlockList();
  for (const network of Object.values(networkInterfaces())) {
    for (const assigned of network ?? []) {
      if (assigned.family.toLowerCase() !== family) continue;
      const [subnet, prefix] = assigned.cidr?.split("/") ?? [];
      if (subnet && prefix) assignedAddresses.addSubnet(subnet, Number(prefix), family);
      else assignedAddresses.addAddress(assigned.address, family);
    }
  }
  return assignedAddresses.check(address, family);
}

export function isPublicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !specialIPv4.check(address, "ipv4");
  return family === 6 && !address.includes("%") &&
    globalIPv6.check(address, "ipv6") && !specialIPv6.check(address, "ipv6");
}

function normalizeLoopback(host: string) {
  if (host.toLowerCase() === "localhost" || host === "127.0.0.1") return "127.0.0.1";
  if (isIP(host) === 6 && !host.includes("%") && new URL(`http://[${host}]`).hostname === "[::1]") return "::1";
}

export class AutopilotNetworkPolicy {
  private readonly loopbackPorts = new Set<number>();
  private readonly nat64: Nat64Guard;

  constructor(private readonly options: NetworkPolicyOptions) {
    this.nat64 = new Nat64Guard(options.lookupNat64);
  }

  async allowPage(url: string) {
    const page = new URL(url);
    if (page.protocol !== "http:" && page.protocol !== "https:")
      throw new Error("Autopiloto opens HTTP and HTTPS pages");
    const loopback = normalizeLoopback(page.hostname.replace(/^\[|\]$/g, ""));
    if (!loopback || page.username || page.password) return;
    const port = Number(page.port || (page.protocol === "http:" ? 80 : 443));
    if (await this.options.isCodeBunPort(port)) throw new Error("CodeBun service port is reserved");
    this.loopbackPorts.add(port);
  }

  async isLoopbackPortAllowed(port: number) {
    return this.loopbackPorts.has(port) && !await this.options.isCodeBunPort(port);
  }

  async canDial({ address, port }: TcpAddress) {
    return normalizeLoopback(address) ? this.isLoopbackPortAllowed(port) : this.options.allowsInternet();
  }

  async findAddresses(target: GuestStreamTarget, signal: AbortSignal): Promise<TcpAddress[]> {
    signal.throwIfAborted();
    const { host, port } = target;
    const loopback = normalizeLoopback(host);
    if (loopback) {
      if (!await this.isLoopbackPortAllowed(port)) return [];
      const addresses = host.toLowerCase() === "localhost" ? ["127.0.0.1", "::1"] : [loopback];
      return addresses.map((address) => ({ address, family: isIP(address) as 4 | 6, port }));
    }
    if (!this.options.allowsInternet() || !INTERNET_PORTS.has(port)) return [];
    const addresses = await this.resolvePublicAddresses(host, signal);
    signal.throwIfAborted();
    return addresses.map((address) => ({ address, family: isIP(address) as 4 | 6, port }));
  }

  private async resolvePublicAddresses(host: string, signal: AbortSignal) {
    const hostname = host.toLowerCase().replace(/\.$/, "");
    if (localDomains.test(hostname)) return [];
    const resolve = this.options.resolveAddresses ?? resolveHostAddresses;
    const addresses = isIP(host) ? [host] : dnsName.test(hostname) ? await resolve(hostname, signal) : [];
    const isHostAddress = this.options.isHostAddress ?? isOnLocalNetwork;
    return addresses.every((address) => isPublicAddress(address) && !isHostAddress(address))
      ? this.nat64.filter([...new Set(addresses)])
      : [];
  }
}
