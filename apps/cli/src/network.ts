/**
 * Where bit can be reached from other computers, when `BIT_HOST` exposes it (round "lan").
 *
 * `bit start`, `bit status` and `bit open` say it, with the one warning that goes with it:
 * the page and the password cross that network unencrypted.
 */
import { networkInterfaces } from "node:os";

import type { Listening } from "@bit/server/listening";

/** One line of warning, said wherever a network address is. */
export const PLAIN_HTTP_WARNING =
  "  over plain HTTP: the page and the password travel unencrypted on that network. Agents' routes answer this machine only.";

const urlOf = (address: string, port: number): string =>
  address.includes(":")
    ? `http://[${address}]:${String(port)}`
    : `http://${address}:${String(port)}`;

const isLoopback = (address: string): boolean =>
  address === "::1" || address.startsWith("127.");

/**
 * The URLs another computer would open: every non-loopback address of this machine for
 * `0.0.0.0` (IPv4) or `::` (both), the address itself for a specific one, none when bit
 * listens on loopback only. Link-local IPv6 addresses are left out: they need an interface
 * name to be opened, which a tablet's address bar does not take.
 */
export const networkUrls = (
  host: string | undefined,
  port: number,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): readonly string[] => {
  if (host === undefined || isLoopback(host)) return [];
  if (host !== "0.0.0.0" && host !== "::") return [urlOf(host, port)];
  const urls: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || isLoopback(entry.address)) continue;
      if (entry.family === "IPv6") {
        if (host !== "::" || entry.address.toLowerCase().startsWith("fe80")) {
          continue;
        }
      }
      urls.push(urlOf(entry.address, port));
    }
  }
  return urls;
};

/** The lines `start`, `status` and `open` print about the network; none on loopback. */
export const networkLines = (
  host: string | undefined,
  port: number,
  interfaces?: ReturnType<typeof networkInterfaces>,
): readonly string[] => {
  if (host === undefined || isLoopback(host)) return [];
  const urls = networkUrls(host, port, interfaces);
  return [
    urls.length === 0
      ? `  on the network (BIT_HOST=${host}): this machine has no network address right now`
      : `  on the network (BIT_HOST=${host}): ${urls.join(", ")}`,
    PLAIN_HTTP_WARNING,
  ];
};

/**
 * The network lines from what the running server **bound** (lan review L4), not from
 * `bit.env`: the URLs of every non-loopback address it listens on, the sentence for a
 * `BIT_HOST` address it could not bind (L3), and a note when `bit.env` has changed since
 * it started. `listening` is the server's own answer (`GET /api/v1/listening`, loopback
 * only); `configured` is what `bit.env` says now.
 */
export const listeningLines = (
  listening: Listening,
  configured: string | undefined,
  interfaces?: ReturnType<typeof networkInterfaces>,
): readonly string[] => {
  const urls = listening.bound
    .filter((address) => !isLoopback(address))
    .flatMap((address) => networkUrls(address, listening.port, interfaces));
  const exposed = listening.bound.some((address) => !isLoopback(address));
  const lines: string[] = [];
  if (exposed) {
    lines.push(
      urls.length === 0
        ? `  on the network (BIT_HOST=${listening.configured ?? ""}): this machine has no network address right now`
        : `  on the network (BIT_HOST=${listening.configured ?? ""}): ${urls.join(", ")}`,
      PLAIN_HTTP_WARNING,
    );
  }
  if (listening.missing !== null) lines.push(`  ${listening.missing.sentence}`);
  if ((listening.configured ?? undefined) !== configured) {
    lines.push(
      `  bit.env now says ${configured === undefined ? "nothing about BIT_HOST (loopback only)" : `BIT_HOST=${configured}`}; that applies at the next start: bit stop, then bit start`,
    );
  }
  return lines;
};
