/**
 * Host a client on this machine dials for a configured API bind address: a
 * wildcard bind is reached on loopback, and an IPv6 literal keeps the URL
 * brackets that `host:port` needs. "localhost" is dialled as written because
 * Bun may bind it to ::1 only.
 */
export function dialableHost(host: string): string {
  const target = ["0.0.0.0", "::", "[::]", ""].includes(host) ? "127.0.0.1" : host;
  return target.includes(":") && !target.startsWith("[") ? `[${target}]` : target;
}
