// Keeping a browser on the public internet.
//
// A workload that opens whatever URL a caller names runs on a machine that can
// also reach a router, a NAS and this collector. Checking the first URL is not
// enough: a public page can redirect to a private address, a script can fetch
// one, and a name can resolve to something else a second later.
//
// So the check sits where every connection is made. The browser is launched
// behind a small proxy on loopback that resolves each host itself, refuses it
// unless every address is public, and then connects to the address it checked
// rather than to the name. Redirects, frames, scripts and workers all go
// through it, and there is no gap between the check and the connection.
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

const NOT_PUBLIC = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NOT_PUBLIC.addSubnet(address, prefix, "ipv4");
// Inside 2000::/3, but documentation or a tunnel that carries an IPv4 address.
for (const [address, prefix] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) {
  NOT_PUBLIC.addSubnet(address, prefix, "ipv6");
}
const GLOBAL_V6 = new net.BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");

/**
 * Whether an IP address is on the public internet. False for loopback, private,
 * link-local, carrier-grade NAT (which is also where tailnets live), multicast
 * and reserved ranges, and for anything that is not an IP address. IPv6 is an
 * allowlist: only global unicast is public.
 */
export function isPublicAddress(raw: string): boolean {
  const ip = raw.replace(/%.*$/, "");
  if (net.isIPv4(ip)) return !NOT_PUBLIC.check(ip, "ipv4");
  if (net.isIPv6(ip)) return GLOBAL_V6.check(ip, "ipv6") && !NOT_PUBLIC.check(ip, "ipv6");
  return false;
}

/** How names resolve and sockets open. Swapped by tests, never by a job. */
export type Net = {
  lookup(host: string): Promise<string[]>;
  connect(address: string, port: number): net.Socket;
};

export const REAL_NET: Net = {
  lookup: async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address),
  connect: (address, port) => net.connect({ host: address, port }),
};

export class NotPublicError extends Error {}

/**
 * The address to connect to for a host, or a throw. Every address the name has
 * must be public: one private address among public ones is a rebinding trick or
 * a split-horizon name, and neither is a page to read.
 */
export async function publicAddressOf(host: string, using: Net): Promise<string> {
  const bare = host.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(bare) ? [bare] : await using.lookup(bare);
  if (addresses.length === 0) throw new Error(`${bare} has no address`);
  if (!addresses.every(isPublicAddress)) {
    throw new NotPublicError(`${bare} is not a public address`);
  }
  return addresses[0];
}

/** Hop-by-hop headers a proxy consumes rather than forwards. */
const HOP = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive"]);

function forwardable(raw: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (!HOP.has(raw[i].toLowerCase())) out.push(raw[i], raw[i + 1]);
  }
  return out;
}

/**
 * Start the proxy. A refused host gets a dropped connection, not an error page:
 * a status code from here could be mistaken for the site's own answer.
 */
export async function startPublicProxy(using: Net = REAL_NET): Promise<{ url: string; close(): Promise<void> }> {
  const sockets = new Set<Duplex>();
  const track = <T extends Duplex>(s: T): T => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
    s.on("error", () => s.destroy());
    return s;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const target = new URL(req.url ?? "");
      if (target.protocol !== "http:") throw new Error("not an http URL");
      const address = await publicAddressOf(target.hostname, using);
      const upstream = http.request({
        method: req.method,
        path: target.pathname + target.search,
        headers: [...forwardable(req.rawHeaders), "Connection", "close"],
        createConnection: () => track(using.connect(address, Number(target.port || 80))),
      });
      upstream.on("response", (r) => {
        res.writeHead(r.statusCode ?? 502, r.statusMessage, forwardable(r.rawHeaders));
        r.pipe(res);
        r.on("error", () => res.destroy());
      });
      upstream.on("error", () => res.destroy());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      res.destroy();
    }
  });

  // https and wss: the browser asks for a tunnel, and speaks TLS through it to
  // the site itself, so nothing here can read or change what is said.
  server.on("connect", async (req, client: Duplex, head: Buffer) => {
    try {
      const target = new URL(`http://${req.url}`);
      const address = await publicAddressOf(target.hostname, using);
      const upstream = track(using.connect(address, Number(target.port || 80)));
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.once("close", () => client.destroy());
      client.once("close", () => upstream.destroy());
    } catch {
      client.destroy();
    }
  });
  server.on("connection", track);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const s of sockets) s.destroy();
    }),
  };
}
