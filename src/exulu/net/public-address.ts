import { BlockList, isIP } from "node:net";
import { promises as dns } from "node:dns";

export const ADDRESS_NOT_FOUND_MESSAGE = "The address of this page could not be found.";

export class BlockedAddressError extends Error {
  constructor() {
    super("This address is not on the public internet and cannot be read.");
    this.name = "BlockedAddressError";
  }
}

export type AddressLookup = (host: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;

const refused = new BlockList();
const refuseV4 = (net: string, prefix: number) => refused.addSubnet(net, prefix, "ipv4");
const refuseV6 = (net: string, prefix: number) => refused.addSubnet(net, prefix, "ipv6");

refuseV4("0.0.0.0", 8); // "this network"
refuseV4("10.0.0.0", 8);
refuseV4("100.64.0.0", 10); // carrier-grade NAT
refuseV4("127.0.0.0", 8);
refuseV4("169.254.0.0", 16); // link local, cloud metadata
refuseV4("172.16.0.0", 12);
refuseV4("192.0.0.0", 24);
refuseV4("192.0.2.0", 24);
refuseV4("192.88.99.0", 24);
refuseV4("192.168.0.0", 16);
refuseV4("198.18.0.0", 15);
refuseV4("198.51.100.0", 24);
refuseV4("203.0.113.0", 24);
refuseV4("224.0.0.0", 4); // multicast
refuseV4("240.0.0.0", 4); // reserved, includes the broadcast address

// IPv6 is allow-listed to global unicast (2000::/3); these are the special blocks inside it.
refuseV6("2001::", 32); // Teredo
refuseV6("2001:db8::", 32); // documentation
refuseV6("2002::", 16); // 6to4, embeds an IPv4 address

const globalUnicastV6 = new BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

/** Expands an IPv6 literal into 8 16-bit groups, or undefined when it is not one. */
const expandV6 = (address: string): number[] | undefined => {
  let text = address.split("%")[0] ?? "";
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.split(".").map(Number);
    text = text.slice(0, -dotted.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const [first = "", second = ""] = halves;
  const head = first ? first.split(":") : [];
  const tail = halves.length === 2 && second ? second.split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined;
};

export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !refused.check(address, "ipv4");
  if (family !== 6) return false;
  const groups = expandV6(address);
  if (!groups) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  // ::ffff:a.b.c.d is an IPv4 address in disguise: judge it as IPv4.
  if ([g0, g1, g2, g3, g4].every((g) => g === 0) && g5 === 0xffff) {
    const v4 = `${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`;
    return !refused.check(v4, "ipv4");
  }
  const canonical = groups.map((g) => g.toString(16)).join(":");
  return globalUnicastV6.check(canonical, "ipv6") && !refused.check(canonical, "ipv6");
};

const defaultLookup: AddressLookup = async (host) => {
  const answers = await dns.lookup(host, { all: true, verbatim: true });
  return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

export const resolvePublicAddress = async (
  host: string,
  lookup: AddressLookup = defaultLookup,
): Promise<{ address: string; family: 4 | 6 }> => {
  const name = host.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const literal = isIP(name);
  if (literal) {
    if (!isPublicAddress(name)) throw new BlockedAddressError();
    return { address: name, family: literal === 6 ? 6 : 4 };
  }
  const lower = name.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) throw new BlockedAddressError();

  let answers: Awaited<ReturnType<AddressLookup>>;
  try {
    answers = await lookup(name);
  } catch {
    throw new Error(ADDRESS_NOT_FOUND_MESSAGE);
  }
  if (!answers.length) throw new Error(ADDRESS_NOT_FOUND_MESSAGE);
  // Every answer must be public: a name that also points inside is refused outright.
  if (!answers.every((a) => isPublicAddress(a.address))) throw new BlockedAddressError();
  return answers[0] as { address: string; family: 4 | 6 };
};
