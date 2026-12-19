/**
 * Staying signed in (round "lan"): the token is kept where a closed tab does not lose it,
 * the operator signs out with a button, and the Connect screen says why it is showing.
 *
 * The real `server` client is used for the storage claim — the fake holds its token in a
 * field and would prove nothing about `localStorage`.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { App } from "../../src/lib/app.svelte";
import { server } from "../../src/lib/client";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Connect from "../../src/lib/screens/Connect.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, ok, sessionProbe } from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

const TOKEN_KEY = "bit.session.token";
let mounted: Mounted | undefined;

afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
  server.setToken(undefined);
});

describe("where the token is kept", () => {
  test("in localStorage, which a closed tab and a new one share; never in sessionStorage", () => {
    server.setToken("a-token-for-this-browser");
    expect(localStorage.getItem(TOKEN_KEY)).toBe("a-token-for-this-browser");
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(server.storedToken()).toBe("a-token-for-this-browser");
    server.setToken(undefined);
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(server.storedToken()).toBeUndefined();
  });

  test("a token another tab stored is found on load", () => {
    localStorage.setItem(TOKEN_KEY, "stored-by-another-tab");
    expect(server.storedToken()).toBe("stored-by-another-tab");
  });
});

describe("signing out", () => {
  test("the title bar's Sign out ends the session on the server and shows Connect", async () => {
    const fake = new FakeServer();
    fake.stored = "a-live-token";
    fake.onProbe = () => ok(sessionProbe());
    const app = new App(fake, new FakeCountdown());
    await app.restore();
    mounted = mountInto(TitleBar, { app });
    await settle();
    const button = document.querySelector('button[aria-label="Sign out"]');
    if (button === null) throw new Error("no Sign out button in the title bar");
    click(button);
    await settle();
    expect(fake.countOf("signOut")).toBe(1);
    expect(app.screen).toBe("connect");
    expect(fake.token).toBeUndefined();
  });
});

describe("what the Connect screen says", () => {
  const connectText = async (setUp: (app: App) => void): Promise<string> => {
    const app = new App(new FakeServer(), new FakeCountdown());
    setUp(app);
    mounted = mountInto(Connect, { app });
    await settle();
    return document.body.textContent?.replace(/\s+/gu, " ") ?? "";
  };

  test("a stored session the server no longer holds", async () => {
    const text = await connectText((app) => {
      app.connectError = "revoked";
    });
    expect(text).toContain(
      "This browser is no longer signed in: it was signed out, or the server's password changed.",
    );
  });

  test("too many wrong passwords, with the wait", async () => {
    const text = await connectText((app) => {
      app.connectError = "throttled";
      app.connectDetail = "30";
    });
    expect(text).toContain(
      "Too many wrong passwords from this device. Try again in 30 s.",
    );
    expect(text).not.toContain("That password was refused");
  });
});
