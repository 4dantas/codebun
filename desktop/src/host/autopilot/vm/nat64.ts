import { Resolver } from "node:dns/promises";
import { BlockList, isIPv6 } from "node:net";

const DISCOVERY_HOST = "ipv4only.arpa.";
const DISCOVERY_TIMEOUT_MS = 3000;
const DISCOVERY_IPV4 = new Set([0xc00000aa, 0xc00000ab]);
const TRANSLATION_PREFIXES = [32, 40, 48, 56, 64, 96];
const RESERVED_BYTE = 8;
const IPV6_BYTES = 16;
const BYTES_PER_GROUP = 2;
const BITS_PER_BYTE = 8;

function readIpv6Bytes(address: string) {
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [first, last] = canonical.split("::");
  const leading = first ? first.split(":") : [];
  const trailing = last ? last.split(":") : [];
  const zeroGroups = IPV6_BYTES / BYTES_PER_GROUP - leading.length - trailing.length;
  const groups = [...leading, ...Array<string>(zeroGroups).fill("0"), ...trailing];
  const bytes = Buffer.alloc(IPV6_BYTES);
  groups.forEach((group, index) => bytes.writeUInt16BE(parseInt(group, 16), index * BYTES_PER_GROUP));
  return bytes;
}

export function readNat64Prefixes(answers: string[]) {
  const prefixes = new BlockList();
  for (const answer of answers) {
    if (!isIPv6(answer) || answer.includes("%")) continue;
    const address = readIpv6Bytes(answer);
    if (address[RESERVED_BYTE] !== 0) continue;
    const compact = Buffer.concat([address.subarray(0, RESERVED_BYTE), address.subarray(RESERVED_BYTE + 1)]);
    for (const prefix of TRANSLATION_PREFIXES) {
      const embedded = prefix === 96 ? address : compact;
      if (DISCOVERY_IPV4.has(embedded.readUInt32BE(prefix / BITS_PER_BYTE)))
        prefixes.addSubnet(answer, prefix, "ipv6");
    }
  }
  return prefixes;
}

async function lookupNat64() {
  const resolver = new Resolver({ timeout: DISCOVERY_TIMEOUT_MS, tries: 1 });
  return resolver.resolve6(DISCOVERY_HOST).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENODATA") return [];
    throw error;
  });
}

export class Nat64Guard {
  private discovery?: Promise<BlockList>;

  constructor(private readonly lookup = lookupNat64) {}

  async filter(addresses: string[]) {
    if (!addresses.some(isIPv6)) return addresses;
    this.discovery ??= this.lookup().then(readNat64Prefixes).finally(() => { this.discovery = undefined; });
    const prefixes = await this.discovery.catch(() => undefined);
    if (!prefixes) return addresses.filter((address) => !isIPv6(address));
    return addresses.some((address) => isIPv6(address) && prefixes.check(address, "ipv6")) ? [] : addresses;
  }
}
