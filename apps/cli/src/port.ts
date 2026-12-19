/**
 * Whether the port bit would listen on is taken (release design §3, review focus 1): `bit
 * start` refuses before launching rather than reporting success off another process's
 * health answer — another bit, or another app on 9292.
 *
 * **It binds what the server will bind** (round "lan"): the loopback address, and with
 * `BIT_HOST` the exposed one — `0.0.0.0`, `::`, or a specific address beside loopback. A
 * connect to 127.0.0.1 used to be the test, and it missed a port held on another address
 * that `0.0.0.0` would still collide with. A bind that fails for any reason is "in use":
 * the server's own bind would fail the same way.
 */
import { createServer } from "node:net";

const LOOPBACK = "127.0.0.1";

/** What binding an address would meet right now. */
export type BindCheck = "free" | "in-use" | "no-such-address";

/** Binds `host:port` and closes it again at once. */
const tryBind = (host: string, port: number): Promise<BindCheck> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code === "EADDRNOTAVAIL" ? "no-such-address" : "in-use");
    });
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => {
        resolve("free");
      });
    });
  });

/** The addresses the server binds for `host` (`BIT_HOST`; unset is loopback). */
export const boundAddresses = (host: string | undefined): readonly string[] =>
  host === undefined || host === LOOPBACK
    ? [LOOPBACK]
    : host === "0.0.0.0" || host === "::"
      ? [host]
      : [LOOPBACK, host];

/**
 * Every address the server would bind, checked in its order; the first that is not free
 * decides. `no-such-address`: `BIT_HOST` names an address this machine does not have.
 */
export const checkBind = async (
  port: number,
  host?: string,
): Promise<BindCheck> => {
  for (const address of boundAddresses(host)) {
    const check = await tryBind(address, port);
    if (check !== "free") return check;
  }
  return "free";
};

/** Whether the server's bind would fail: the port is taken, or the address is not here. */
export const portInUse = async (
  port: number,
  host?: string,
): Promise<boolean> => (await checkBind(port, host)) !== "free";
