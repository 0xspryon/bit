/**
 * The browser session registry and the password it checks, against a real control file.
 *
 * None of this uses an in-memory database: the password hash is a row in
 * `control.sqlite`, "generated once" is a claim about what a second boot against the same
 * file does, and a decoder cannot be trusted to prove either. The expiry tests drive
 * `TestClock` rather than sleeping, because the lifetimes are days and a test that waited
 * for them would not be a test. Sessions are stored (round "lan"): what reaches the file,
 * and what a new registry over the same file sees, is read back from the file itself.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";

import {
  BrowserSessions,
  BUSY_RETRY_SECONDS,
  FIRST_LOCKOUT_MS,
  FREE_FAILURES,
  LAST_USE_WRITE_INTERVAL_MS,
  LOOPBACK_FAILURE_KEY,
  LOOPBACK_MAX_LOCKOUT_MS,
  MAX_CHECKS_IN_FLIGHT,
  MAX_CHECKS_PER_ADDRESS,
  MAX_LOCKOUT_MS,
  PASSWORD_SETTING_KEY,
  SESSION_IDLE_LIFETIME_MS,
  SESSION_MAX_LIFETIME_MS,
  ensureServerPassword,
  failureKey,
  hashToken,
  lockoutAfter,
} from "./browserSessions";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { DatabaseError } from "../persistence/sql";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newRoot = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-sessions-"));
  directories.push(directory);
  return directory;
};

/** Runs against a real `control.sqlite` under `root`, with its own session registry. */
const withRoot = <A, E>(
  root: string,
  use: Effect.Effect<A, E, BrowserSessions | FleetStore>,
  options?: {
    readonly testClock?: boolean;
    /** The registry under test, when it is not the generated-password one. */
    readonly sessions?: Layer.Layer<BrowserSessions, never, FleetStore>;
  },
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      use.pipe(
        Effect.provide(
          (options?.sessions ?? BrowserSessions.layer).pipe(
            Layer.provideMerge(FleetStore.layer(fleetRootsAt(root))),
          ),
        ),
        Effect.provide(
          options?.testClock === true ? TestClock.layer() : Layer.empty,
        ),
      ) as Effect.Effect<A, E, never>,
    ),
  );

describe("the server password", () => {
  test("is generated once, stored as a hash, and never handed back again", async () => {
    const root = newRoot();
    const first = await withRoot(
      root,
      Effect.gen(function* () {
        const state = yield* ensureServerPassword();
        const fleet = yield* FleetStore;
        return {
          generated: state.generated,
          stored: yield* fleet.setting(PASSWORD_SETTING_KEY),
        };
      }),
    );
    expect(first.generated).toBeString();
    // 5 groups of 5 from a 31-symbol alphabet: around 124 bits, which is why there is no
    // complexity rule and no rotation policy.
    expect(first.generated).toMatch(/^[a-z2-9]{5}(-[a-z2-9]{5}){4}$/);
    expect(first.stored).toStartWith("$argon2id$");
    // The plaintext is not what is stored. Nothing can print it a second time because
    // nothing keeps it.
    expect(first.stored).not.toContain(first.generated ?? "never");

    const second = await withRoot(
      root,
      Effect.gen(function* () {
        const state = yield* ensureServerPassword();
        const fleet = yield* FleetStore;
        return {
          generated: state.generated,
          stored: yield* fleet.setting(PASSWORD_SETTING_KEY),
        };
      }),
    );
    expect(second.generated).toBeUndefined();
    expect(second.stored).toBe(first.stored);
  });

  test("bit start's hand-off file goes once the hash is stored, and stays when storing fails (review L2)", async () => {
    const root = newRoot();
    const handedOff = join(root, "password-to-store");
    writeFileSync(handedOff, "typed-just-now", { mode: 0o600 });
    // A boot that fails before the hash is stored: the file is left for the next start.
    const failed = await withRoot(
      root,
      Effect.gen(function* () {
        const fleet = yield* FleetStore;
        return yield* Effect.result(
          ensureServerPassword("typed-just-now", { handedOff }).pipe(
            Effect.provideService(FleetStore, {
              ...fleet,
              setSetting: () =>
                Effect.fail(
                  new DatabaseError({
                    operation: "query",
                    reason: "the disk is full",
                    cause: undefined,
                  }),
                ),
            }),
          ),
        );
      }),
    );
    expect(failed._tag).toBe("Failure");
    expect(existsSync(handedOff)).toBe(true);
    // Stored: gone.
    const stored = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("typed-just-now", { handedOff });
        return yield* (yield* FleetStore).setting(PASSWORD_SETTING_KEY);
      }),
    );
    expect(stored).toStartWith("$argon2id$");
    expect(existsSync(handedOff)).toBe(false);
  });

  test("a configured password becomes the stored one, and a later boot without it keeps it", async () => {
    const root = newRoot();
    // Release design §3: `BIT_PASSWORD`, when set, replaces the stored hash, so setting it
    // once on the first start is enough.
    const first = await withRoot(
      root,
      Effect.gen(function* () {
        const result = yield* ensureServerPassword("set-by-the-operator");
        const sessions = yield* BrowserSessions;
        const fleet = yield* FleetStore;
        return {
          generated: result.generated,
          stored: yield* fleet.setting(PASSWORD_SETTING_KEY),
          opened: (yield* Effect.result(sessions.open("set-by-the-operator")))
            ._tag,
        };
      }),
    );
    expect(first.generated).toBeUndefined();
    expect(first.stored).toStartWith("$argon2id$");
    expect(first.stored).not.toContain("set-by-the-operator");
    expect(first.opened).toBe("Success");

    const later = await withRoot(
      root,
      Effect.gen(function* () {
        const result = yield* ensureServerPassword();
        const sessions = yield* BrowserSessions;
        return {
          generated: result.generated,
          opened: (yield* Effect.result(sessions.open("set-by-the-operator")))
            ._tag,
        };
      }),
    );
    expect(later.generated).toBeUndefined();
    expect(later.opened).toBe("Success");
  });

  test("a configured password replaces a generated one: the old fails, the new opens", async () => {
    const root = newRoot();
    const generated = await withRoot(
      root,
      Effect.map(ensureServerPassword(), (state) => state.generated ?? ""),
    );
    expect(generated).not.toBe("");
    const observed = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("reset-by-the-operator");
        const sessions = yield* BrowserSessions;
        return {
          old: (yield* Effect.result(sessions.open(generated)))._tag,
          fresh: (yield* Effect.result(sessions.open("reset-by-the-operator")))
            ._tag,
        };
      }),
    );
    expect(observed).toEqual({ old: "Failure", fresh: "Success" });
  });

  test("a configured password opens a session and a wrong one is refused", async () => {
    const root = newRoot();
    const observed = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const refusal = yield* Effect.flip(sessions.open("not-it"));
        const issued = yield* sessions.open("set-by-the-operator");
        return {
          refusal,
          lookup: yield* sessions.resolve(Redacted.value(issued.token)),
        };
      }),
      { sessions: BrowserSessions.layerWithPassword("set-by-the-operator") },
    );
    expect(observed.refusal._tag).toBe("SessionRefused");
    expect(observed.lookup._tag).toBe("Active");
  });

  test("refuses every password when no hash is recorded, rather than accepting any", async () => {
    const root = newRoot();
    // Deliberately *not* calling `ensureServerPassword`: this is the fleet root whose
    // settings row was removed by hand, and the fail-closed direction is the one that
    // matters.
    const refusal = await withRoot(
      root,
      Effect.flatMap(BrowserSessions, (sessions) =>
        Effect.flip(sessions.open("anything-at-all")),
      ),
    );
    expect(refusal._tag).toBe("SessionRefused");
    expect(refusal).toMatchObject({ reason: "no_password_set" });
  });
});

describe("opening a session", () => {
  test("the right password issues a token; a wrong one issues nothing", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const password = (yield* ensureServerPassword()).generated ?? "";
        const refusal = yield* Effect.flip(sessions.open(`${password}x`));
        const afterRefusal = yield* sessions.size;
        const issued = yield* sessions.open(password);
        return {
          refusal,
          afterRefusal,
          size: yield* sessions.size,
          token: Redacted.value(issued.token),
          session: issued.session,
          lookup: yield* sessions.resolve(Redacted.value(issued.token)),
        };
      }),
    );
    expect(outcome.refusal).toMatchObject({ reason: "invalid_password" });
    // "issues no session" is the claim Day 1 is tested by, so it is asserted as the
    // absence of a registry entry rather than as the presence of an error.
    expect(outcome.afterRefusal).toBe(0);
    expect(outcome.size).toBe(1);
    expect(outcome.token).toMatch(/^[0-9a-f]{64}$/);
    // Unused, a session ends thirty days on: the earlier of the idle and the hard limit.
    expect(outcome.session.expiresAt - outcome.session.issuedAt).toBe(
      SESSION_IDLE_LIFETIME_MS,
    );
    expect(outcome.lookup).toMatchObject({ _tag: "Active" });
  });

  test("an empty token and an unrecognised one are both unknown, not active", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        yield* ensureServerPassword();
        return {
          empty: yield* sessions.resolve(""),
          unrecognised: yield* sessions.resolve("f".repeat(64)),
          size: yield* sessions.size,
        };
      }),
    );
    // An empty bearer is what a request with no `Authorization` header decodes to, so it
    // has to be a lookup that fails rather than one that happens to miss the map.
    expect(outcome.empty._tag).toBe("Unknown");
    expect(outcome.unrecognised._tag).toBe("Unknown");
    expect(outcome.size).toBe(0);
  });

  test("an empty password is refused like any other wrong one", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        yield* ensureServerPassword();
        return {
          refusal: yield* Effect.flip(sessions.open("")),
          size: yield* sessions.size,
        };
      }),
    );
    expect(outcome.refusal).toMatchObject({ reason: "invalid_password" });
    expect(outcome.size).toBe(0);
  });
});

describe("a session's lifetime", () => {
  test("expires on its own clock, and reports expiry before it forgets", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const password = (yield* ensureServerPassword()).generated ?? "";
        const issued = yield* sessions.open(password);
        const token = Redacted.value(issued.token);
        const fresh = yield* sessions.resolve(token);
        yield* TestClock.adjust(SESSION_IDLE_LIFETIME_MS);
        const stale = yield* sessions.resolve(token);
        // A second lookup of the same token: the first one removed it, so the registry
        // does not keep a list of everybody who has ever timed out.
        const again = yield* sessions.resolve(token);
        return { fresh, stale, again, size: yield* sessions.size };
      }),
      { testClock: true },
    );
    expect(outcome.fresh._tag).toBe("Active");
    expect(outcome.stale._tag).toBe("Expired");
    expect(outcome.again._tag).toBe("Unknown");
    expect(outcome.size).toBe(0);
  });

  test("closing a session ends it, and is idempotent", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const password = (yield* ensureServerPassword()).generated ?? "";
        const issued = yield* sessions.open(password);
        yield* sessions.close(issued.token);
        const first = yield* sessions.resolve(Redacted.value(issued.token));
        yield* sessions.close(issued.token);
        return { first, size: yield* sessions.size };
      }),
    );
    expect(outcome.first._tag).toBe("Unknown");
    expect(outcome.size).toBe(0);
  });

  test("two sessions from one password are independent tokens", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const password = (yield* ensureServerPassword()).generated ?? "";
        const one = yield* sessions.open(password);
        const two = yield* sessions.open(password);
        yield* sessions.close(one.token);
        return {
          distinct: Redacted.value(one.token) !== Redacted.value(two.token),
          closed: yield* sessions.resolve(Redacted.value(one.token)),
          open: yield* sessions.resolve(Redacted.value(two.token)),
        };
      }),
    );
    expect(outcome.distinct).toBe(true);
    expect(outcome.closed._tag).toBe("Unknown");
    expect(outcome.open._tag).toBe("Active");
  });
});

/** The stored rows, read from the file itself after the registry has closed it. */
const storedRows = (root: string) => {
  const database = new Database(join(root, "control.sqlite"), {
    readonly: true,
  });
  try {
    return database
      .query(
        "SELECT token_hash, session_id, issued_at, expires_at, last_used_at FROM browser_sessions ORDER BY issued_at",
      )
      .all() as {
      token_hash: string;
      session_id: string;
      issued_at: number;
      expires_at: number;
      last_used_at: number;
    }[];
  } finally {
    database.close();
  }
};

/** Every byte the control database has on disk, its WAL included. */
const controlBytes = (root: string): string =>
  ["control.sqlite", "control.sqlite-wal"]
    .map((name) => join(root, name))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file).toString("latin1"))
    .join("");

describe("stored sessions (round lan)", () => {
  test("a session survives a restart: a new registry over the same file resolves it", async () => {
    const root = newRoot();
    const token = await withRoot(
      root,
      Effect.gen(function* () {
        const password = (yield* ensureServerPassword()).generated ?? "";
        const issued = yield* (yield* BrowserSessions).open(password);
        return Redacted.value(issued.token);
      }),
    );
    const after = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword();
        return yield* (yield* BrowserSessions).resolve(token);
      }),
    );
    expect(after._tag).toBe("Active");
  });

  test("only the token's hash reaches the file, never the token", async () => {
    const root = newRoot();
    const token = await withRoot(
      root,
      Effect.gen(function* () {
        const password = (yield* ensureServerPassword()).generated ?? "";
        const issued = yield* (yield* BrowserSessions).open(password);
        return Redacted.value(issued.token);
      }),
    );
    const rows = storedRows(root);
    expect(rows.map((row) => row.token_hash)).toEqual([hashToken(token)]);
    expect(rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(rows[0]?.token_hash).not.toBe(token);
    // The session id is its own random value, not derived from the token.
    expect(rows[0]?.session_id).toMatch(/^ses_[0-9a-f]{16}$/u);
    expect(controlBytes(root)).not.toContain(token);
  });

  test("a password change ends every session; the same password again ends none", async () => {
    const root = newRoot();
    const tokens = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("first-password");
        const sessions = yield* BrowserSessions;
        const one = yield* sessions.open("first-password");
        const two = yield* sessions.open("first-password");
        return [Redacted.value(one.token), Redacted.value(two.token)];
      }),
    );
    // BIT_PASSWORD kept in bit.env is read on every start: unchanged, nobody is signed out.
    const kept = await withRoot(
      root,
      Effect.gen(function* () {
        const state = yield* ensureServerPassword("first-password");
        const sessions = yield* BrowserSessions;
        return {
          changed: state.changed,
          lookups: [
            (yield* sessions.resolve(tokens[0] ?? ""))._tag,
            (yield* sessions.resolve(tokens[1] ?? ""))._tag,
          ],
        };
      }),
    );
    expect(kept).toEqual({ changed: false, lookups: ["Active", "Active"] });
    const changed = await withRoot(
      root,
      Effect.gen(function* () {
        const state = yield* ensureServerPassword("second-password");
        const sessions = yield* BrowserSessions;
        return {
          changed: state.changed,
          lookups: [
            (yield* sessions.resolve(tokens[0] ?? ""))._tag,
            (yield* sessions.resolve(tokens[1] ?? ""))._tag,
          ],
          size: yield* sessions.size,
        };
      }),
    );
    expect(changed).toEqual({
      changed: true,
      lookups: ["Unknown", "Unknown"],
      size: 0,
    });
  });

  test("any write of the password's hash ends every session, not only BIT_PASSWORD's", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const password = (yield* ensureServerPassword()).generated ?? "";
        const sessions = yield* BrowserSessions;
        const issued = yield* sessions.open(password);
        const fleet = yield* FleetStore;
        yield* fleet.setSetting(
          PASSWORD_SETTING_KEY,
          yield* Effect.promise(() => Bun.password.hash("another")),
        );
        // Another setting does not.
        const again = yield* sessions.open("another");
        yield* fleet.setSetting("some.other.setting", "x");
        return {
          first: (yield* sessions.resolve(Redacted.value(issued.token)))._tag,
          second: (yield* sessions.resolve(Redacted.value(again.token)))._tag,
        };
      }),
    );
    expect(outcome).toEqual({ first: "Unknown", second: "Active" });
  });

  test("the last use is written at most once an hour", async () => {
    const root = newRoot();
    const token = await withRoot(
      root,
      Effect.gen(function* () {
        const password = (yield* ensureServerPassword()).generated ?? "";
        const sessions = yield* BrowserSessions;
        const issued = yield* sessions.open(password);
        const token = Redacted.value(issued.token);
        for (let minute = 1; minute < 60; minute += 1) {
          yield* TestClock.adjust(60 * 1000);
          yield* sessions.resolve(token);
        }
        return token;
      }),
      { testClock: true },
    );
    // Fifty-nine requests in the first hour: the row still says it was last used at issue.
    expect(storedRows(root).map((row) => row.last_used_at)).toEqual([0]);
    await withRoot(
      root,
      Effect.gen(function* () {
        yield* TestClock.adjust(LAST_USE_WRITE_INTERVAL_MS);
        yield* (yield* BrowserSessions).resolve(token);
      }),
      { testClock: true },
    );
    expect(storedRows(root).map((row) => row.last_used_at)).toEqual([
      LAST_USE_WRITE_INTERVAL_MS,
    ]);
  });

  test("used, a session lives past thirty days but never past ninety", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const password = (yield* ensureServerPassword()).generated ?? "";
        const sessions = yield* BrowserSessions;
        const token = Redacted.value((yield* sessions.open(password)).token);
        const seen: string[] = [];
        // Used every 29 days: the idle limit never passes.
        const day = 24 * 60 * 60 * 1000;
        for (let used = 0; used < 3; used += 1) {
          yield* TestClock.adjust(29 * day);
          seen.push((yield* sessions.resolve(token))._tag);
        }
        // Day 87, then day 90: the hard end, however recently it was used.
        yield* TestClock.adjust(3 * day);
        seen.push((yield* sessions.resolve(token))._tag);
        return { seen, max: SESSION_MAX_LIFETIME_MS / day };
      }),
      { testClock: true },
    );
    expect(outcome).toEqual({
      seen: ["Active", "Active", "Active", "Expired"],
      max: 90,
    });
  });

  test("an expired row is never accepted, and expired rows are deleted when a registry starts", async () => {
    const root = newRoot();
    await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword();
        const fleet = yield* FleetStore;
        // Rows as a server that stopped long ago left them: one past its hard end, one idle
        // for thirty days, one still good.
        yield* fleet.browserSessions.insert({
          tokenHash: hashToken("past-its-end"),
          sessionId: "ses_past",
          issuedAt: -SESSION_MAX_LIFETIME_MS - 1,
          expiresAt: -1,
          lastUsedAt: -2,
        });
        yield* fleet.browserSessions.insert({
          tokenHash: hashToken("idle-too-long"),
          sessionId: "ses_idle",
          issuedAt: -SESSION_IDLE_LIFETIME_MS,
          expiresAt: SESSION_MAX_LIFETIME_MS,
          lastUsedAt: -SESSION_IDLE_LIFETIME_MS,
        });
        yield* fleet.browserSessions.insert({
          tokenHash: hashToken("still-good"),
          sessionId: "ses_good",
          issuedAt: 0,
          expiresAt: SESSION_MAX_LIFETIME_MS,
          lastUsedAt: 0,
        });
      }),
      { testClock: true },
    );
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        return {
          size: yield* sessions.size,
          past: (yield* sessions.resolve("past-its-end"))._tag,
          idle: (yield* sessions.resolve("idle-too-long"))._tag,
          good: (yield* sessions.resolve("still-good"))._tag,
        };
      }),
      { testClock: true },
    );
    expect(outcome).toEqual({
      size: 1,
      past: "Unknown",
      idle: "Unknown",
      good: "Active",
    });
  });

  test("the start sweep runs at the current time, not at the epoch (lan review R15)", async () => {
    const root = newRoot();
    // Real time, not TestClock's zero: a sweep run at 0 would find nothing expired here.
    const now = Date.now();
    await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword();
        const fleet = yield* FleetStore;
        yield* fleet.browserSessions.insert({
          tokenHash: hashToken("ended-an-hour-ago"),
          sessionId: "ses_ended",
          issuedAt: now - SESSION_MAX_LIFETIME_MS,
          expiresAt: now - 60 * 60 * 1000,
          lastUsedAt: now - 2 * 60 * 60 * 1000,
        });
        yield* fleet.browserSessions.insert({
          tokenHash: hashToken("idle-since-last-month"),
          sessionId: "ses_idle_month",
          issuedAt: now - SESSION_IDLE_LIFETIME_MS - 1000,
          expiresAt: now + SESSION_MAX_LIFETIME_MS,
          lastUsedAt: now - SESSION_IDLE_LIFETIME_MS - 1000,
        });
      }),
    );
    // Only a registry starting, no resolve: the rows must already be gone.
    const left = await withRoot(
      root,
      Effect.flatMap(BrowserSessions, (sessions) => sessions.size),
    );
    expect(left).toBe(0);
  });

  test("an expired row met by a request is refused as expired, and deleted", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const password = (yield* ensureServerPassword()).generated ?? "";
        const sessions = yield* BrowserSessions;
        const token = Redacted.value((yield* sessions.open(password)).token);
        yield* TestClock.adjust(SESSION_IDLE_LIFETIME_MS - 1);
        const justBefore = (yield* sessions.resolve(token))._tag;
        const fleet = yield* FleetStore;
        // Push its stored last use back, as if unused for thirty days.
        yield* fleet.browserSessions.touch(hashToken(token), -1);
        const after = (yield* sessions.resolve(token))._tag;
        return { justBefore, after, size: yield* sessions.size };
      }),
      { testClock: true },
    );
    expect(outcome).toEqual({
      justBefore: "Active",
      after: "Expired",
      size: 0,
    });
  });

  test("signing out deletes the session's row", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const password = (yield* ensureServerPassword()).generated ?? "";
        const sessions = yield* BrowserSessions;
        const kept = yield* sessions.open(password);
        const issued = yield* sessions.open(password);
        yield* sessions.end(issued.session.sessionId);
        return {
          ended: (yield* sessions.resolve(Redacted.value(issued.token)))._tag,
          kept: (yield* sessions.resolve(Redacted.value(kept.token)))._tag,
        };
      }),
    );
    expect(outcome).toEqual({ ended: "Unknown", kept: "Active" });
    expect(storedRows(root)).toHaveLength(1);
  });
});

describe("failed logins are slowed down per address (round lan)", () => {
  test("the lockout grows from thirty seconds to five minutes, never more", () => {
    expect(
      Array.from({ length: 12 }, (_, index) => lockoutAfter(index + 1)),
    ).toEqual([
      0,
      0,
      0,
      0,
      FIRST_LOCKOUT_MS,
      2 * FIRST_LOCKOUT_MS,
      4 * FIRST_LOCKOUT_MS,
      8 * FIRST_LOCKOUT_MS,
      MAX_LOCKOUT_MS,
      MAX_LOCKOUT_MS,
      MAX_LOCKOUT_MS,
      MAX_LOCKOUT_MS,
    ]);
    expect(FREE_FAILURES).toBe(5);
    expect(MAX_LOCKOUT_MS).toBe(5 * 60 * 1000);
  });

  test("locked out, even the right password is refused unchecked; another address is not; it lapses", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("the-right-one");
        const sessions = yield* BrowserSessions;
        const tablet = "192.168.1.77";
        const refusals: string[] = [];
        for (let attempt = 0; attempt < FREE_FAILURES; attempt += 1) {
          refusals.push(
            (yield* Effect.flip(sessions.open("wrong", tablet))).reason,
          );
        }
        const locked = yield* Effect.flip(
          sessions.open("the-right-one", tablet),
        );
        const elsewhere = (yield* Effect.result(
          sessions.open("the-right-one", "127.0.0.1"),
        ))._tag;
        yield* TestClock.adjust(FIRST_LOCKOUT_MS - 1000);
        const stillLocked = (yield* Effect.flip(
          sessions.open("the-right-one", tablet),
        )).reason;
        yield* TestClock.adjust(1000);
        const lapsed = (yield* Effect.result(
          sessions.open("the-right-one", tablet),
        ))._tag;
        // A success forgets the address: the next wrong password is a free one again.
        const fresh = (yield* Effect.flip(sessions.open("wrong", tablet)))
          .reason;
        return {
          refusals,
          locked: {
            reason: locked.reason,
            retryAfterSeconds:
              locked._tag === "SessionRefused"
                ? locked.retryAfterSeconds
                : undefined,
          },
          elsewhere,
          stillLocked,
          lapsed,
          fresh,
        };
      }),
      { testClock: true },
    );
    expect(outcome).toEqual({
      refusals: Array.from({ length: FREE_FAILURES }, () => "invalid_password"),
      locked: { reason: "throttled", retryAfterSeconds: 30 },
      elsewhere: "Success",
      stillLocked: "throttled",
      lapsed: "Success",
      fresh: "invalid_password",
    });
  });

  test("loopback is slowed down too", async () => {
    const root = newRoot();
    const reason = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("the-right-one");
        const sessions = yield* BrowserSessions;
        for (let attempt = 0; attempt < FREE_FAILURES; attempt += 1) {
          yield* Effect.flip(sessions.open("wrong", "127.0.0.1"));
        }
        return (yield* Effect.flip(sessions.open("the-right-one", "127.0.0.1")))
          .reason;
      }),
      { testClock: true },
    );
    expect(reason).toBe("throttled");
  });
  test("a success clears the address: after it, five free failures again (lan review R7)", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("the-right-one");
        const sessions = yield* BrowserSessions;
        const tablet = "192.168.1.77";
        for (let attempt = 0; attempt < FREE_FAILURES - 1; attempt += 1) {
          yield* Effect.flip(sessions.open("wrong", tablet));
        }
        const signedIn = (yield* Effect.result(
          sessions.open("the-right-one", tablet),
        ))._tag;
        // Four mistypes, a sign-in, one more mistype: a count that a success did not clear
        // would stand at six now, and lock the operator out.
        const mistype = (yield* Effect.flip(sessions.open("wrong", tablet)))
          .reason;
        const again = (yield* Effect.result(
          sessions.open("the-right-one", tablet),
        ))._tag;
        return { signedIn, mistype, again };
      }),
      { testClock: true },
    );
    expect(outcome).toEqual({
      signedIn: "Success",
      mistype: "invalid_password",
      again: "Success",
    });
  });

  test("forty concurrent wrong passwords from one address, in waves, get five checks in all (lan review H1)", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const tablet = "192.168.1.77";
        const reasons: string[] = [];
        for (let wave = 0; wave < 8; wave += 1) {
          const burst = yield* Effect.forEach(
            Array.from({ length: 40 }, () => "wrong"),
            (password) =>
              Effect.map(
                Effect.flip(sessions.open(password, tablet)),
                (refused) => refused.reason,
              ),
            { concurrency: "unbounded" },
          );
          reasons.push(...burst);
        }
        const next = yield* Effect.flip(sessions.open("the-right-one", tablet));
        return {
          checked: reasons.filter((reason) => reason === "invalid_password")
            .length,
          throttled: reasons.filter((reason) => reason === "throttled").length,
          next: next.reason,
        };
      }),
      { sessions: BrowserSessions.layerWithPassword("the-right-one") },
    );
    expect(outcome).toEqual({
      checked: FREE_FAILURES,
      throttled: 8 * 40 - FREE_FAILURES,
      next: "throttled",
    });
  });

  test("an attempt is counted before its check: a request dropped mid-check still counts (lan review H1)", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const tablet = "192.168.1.78";
        for (let attempt = 0; attempt < FREE_FAILURES; attempt += 1) {
          const fiber = yield* Effect.forkChild(sessions.open("wrong", tablet));
          // Long enough for the attempt to be admitted and its check started, far too
          // short for argon2 to finish; then the request goes away.
          yield* Effect.sleep("2 millis");
          yield* Fiber.interrupt(fiber);
          // The check runs on and holds the address's slot until it settles.
          yield* Effect.sleep("400 millis");
        }
        return (yield* Effect.flip(sessions.open("the-right-one", tablet)))
          .reason;
      }),
      { sessions: BrowserSessions.layerWithPassword("the-right-one") },
    );
    expect(outcome).toBe("throttled");
  });

  test("at most two checks run at once across every address; over that, throttled at once (lan review H1)", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const refusals = yield* Effect.forEach(
          Array.from(
            { length: 40 },
            (_, index) => `10.1.0.${String(index + 1)}`,
          ),
          (address) => Effect.flip(sessions.open("wrong", address)),
          { concurrency: "unbounded" },
        );
        // Once they settle, the slots are free again.
        const after = (yield* Effect.result(
          sessions.open("the-right-one", "10.2.0.1"),
        ))._tag;
        const busy = refusals.filter(
          (refused) => refused.reason === "throttled",
        );
        return {
          checked: refusals.filter(
            (refused) => refused.reason === "invalid_password",
          ).length,
          busy: busy.length,
          retry: [
            ...new Set(
              busy.map((refused) =>
                refused._tag === "SessionRefused"
                  ? refused.retryAfterSeconds
                  : undefined,
              ),
            ),
          ],
          after,
        };
      }),
      { sessions: BrowserSessions.layerWithPassword("the-right-one") },
    );
    expect(MAX_CHECKS_IN_FLIGHT).toBe(2);
    expect(outcome).toEqual({
      checked: MAX_CHECKS_IN_FLIGHT,
      busy: 40 - MAX_CHECKS_IN_FLIGHT,
      retry: [BUSY_RETRY_SECONDS],
      after: "Success",
    });
  });

  test("one address holds one check at a time, so a guesser cannot take both slots from the operator (lan review H1)", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        // Started in this order: two guesses from one address, then the operator from another.
        const results = yield* Effect.forEach(
          [
            ["wrong", "10.4.0.1"],
            ["wrong", "10.4.0.1"],
            ["the-right-one", "10.4.0.2"],
          ] as const,
          ([password, address]) =>
            Effect.result(sessions.open(password, address)),
          { concurrency: "unbounded" },
        );
        return results.map((result) =>
          result._tag === "Success"
            ? "signed in"
            : result.failure._tag === "SessionRefused"
              ? result.failure.reason
              : result.failure._tag,
        );
      }),
      { sessions: BrowserSessions.layerWithPassword("the-right-one") },
    );
    expect(MAX_CHECKS_PER_ADDRESS).toBe(1);
    expect(outcome).toEqual(["invalid_password", "throttled", "signed in"]);
  });

  test("failures are counted per IPv4 address, per IPv6 /64, and once for all of loopback (lan review L1, L2)", () => {
    expect({
      v4: failureKey("192.168.1.7"),
      v4other: failureKey("192.168.1.8"),
      mapped: failureKey("::ffff:192.168.1.7"),
      v6: failureKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"),
      v6padded: failureKey("2001:0DB8:0001:0002::1"),
      v6embedded: failureKey("2001:db8:1:2::192.0.2.1"),
      v6other: failureKey("2001:db8:1:3::1"),
      linkLocal: failureKey("fe80::1%eth0"),
      loopback: [
        failureKey("127.0.0.1"),
        failureKey("127.0.0.2"),
        failureKey("127.255.0.9"),
        failureKey("::1"),
        failureKey("::ffff:127.0.0.1"),
      ],
      none: failureKey(undefined),
    }).toEqual({
      v4: "192.168.1.7",
      v4other: "192.168.1.8",
      mapped: "192.168.1.7",
      v6: "2001:db8:1:2::/64",
      v6padded: "2001:db8:1:2::/64",
      v6embedded: "2001:db8:1:2::/64",
      v6other: "2001:db8:1:3::/64",
      linkLocal: "fe80:0:0:0::/64",
      loopback: Array.from({ length: 5 }, () => LOOPBACK_FAILURE_KEY),
      none: "unknown",
    });
  });

  test("rotating IPv6 addresses inside one /64 shares one count (lan review L1)", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("the-right-one");
        const sessions = yield* BrowserSessions;
        const reasons: string[] = [];
        for (let host = 1; host <= FREE_FAILURES; host += 1) {
          reasons.push(
            (yield* Effect.flip(
              sessions.open("wrong", `2001:db8:1:2::${host.toString(16)}`),
            )).reason,
          );
        }
        const sameSlash64 = (yield* Effect.flip(
          sessions.open("the-right-one", "2001:db8:1:2:dead:beef:0:1"),
        )).reason;
        const otherSlash64 = (yield* Effect.result(
          sessions.open("the-right-one", "2001:db8:1:3::1"),
        ))._tag;
        return { reasons, sameSlash64, otherSlash64 };
      }),
      { testClock: true },
    );
    expect(outcome).toEqual({
      reasons: Array.from({ length: FREE_FAILURES }, () => "invalid_password"),
      sameSlash64: "throttled",
      otherSlash64: "Success",
    });
  });

  test("loopback is one count, capped at thirty seconds: a local guesser cannot lock the operator out for long (lan review L2)", async () => {
    expect(
      Array.from({ length: 12 }, (_, index) => lockoutAfter(index + 1, true)),
    ).toEqual([
      0,
      0,
      0,
      0,
      ...Array.from({ length: 8 }, () => LOOPBACK_MAX_LOCKOUT_MS),
    ]);
    expect(LOOPBACK_MAX_LOCKOUT_MS).toBe(30 * 1000);
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        yield* ensureServerPassword("the-right-one");
        const sessions = yield* BrowserSessions;
        // A local guesser spends the free failures, from more than one loopback address.
        for (const address of [
          "127.0.0.1",
          "127.0.0.2",
          "::1",
          "127.9.9.9",
          "127.0.0.1",
        ]) {
          yield* Effect.flip(sessions.open("wrong", address));
        }
        // …and then keeps re-arming the lockout each time it lapses, ten times over.
        const waits: number[] = [];
        for (let round = 0; round < 10; round += 1) {
          const refused = yield* Effect.flip(
            sessions.open("the-right-one", "127.0.0.1"),
          );
          const seconds =
            refused._tag === "SessionRefused"
              ? (refused.retryAfterSeconds ?? 0)
              : 0;
          waits.push(seconds);
          yield* TestClock.adjust(seconds * 1000);
          yield* Effect.flip(sessions.open("wrong", "::1"));
        }
        // The operator's right password, once the last lockout lapses.
        yield* TestClock.adjust(LOOPBACK_MAX_LOCKOUT_MS);
        const operator = (yield* Effect.result(
          sessions.open("the-right-one", "127.0.0.1"),
        ))._tag;
        return { longest: Math.max(...waits), operator };
      }),
      { testClock: true },
    );
    expect(outcome).toEqual({ longest: 30, operator: "Success" });
  });
});
