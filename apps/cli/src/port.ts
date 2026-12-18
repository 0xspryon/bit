/**
 * Whether something already listens on a port (release design §3, review focus 1): `bit
 * start` refuses before launching rather than reporting success off another process's
 * health answer — another bit, or another app on 9292.
 *
 * A TCP connect to 127.0.0.1, where bit listens: refused means free. A connect that does
 * not settle in a second is taken as "in use" — something is there, even if it is slow.
 */
import { connect } from "node:net";

export const portInUse = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const settle = (inUse: boolean) => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(1000, () => settle(true));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
