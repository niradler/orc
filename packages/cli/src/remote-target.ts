/** Task contents and destination credentials require TLS outside loopback. */
export function resolveRemoteBase(target: string): string {
  const value = target.trim();
  const raw = /^(?:\[[^\]]+\]|[\w.-]+):\d{1,5}$/.test(value) ? `http://${value}` : value;
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw))
    throw new Error("Pass an ORC_API_BASE URL or loopback host:port");
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash)
    throw new Error("Destination must not include credentials, a query or a fragment");
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw new Error("Use HTTPS for a remote destination");
  return url.href.replace(/\/+$/, "").replace(/\/api$/, "");
}
