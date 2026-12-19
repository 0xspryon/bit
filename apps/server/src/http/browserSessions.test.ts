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

import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";

import {
  BrowserSessions,
  LAST_USE_WRITE_INTERVAL_MS,
  PASSWORD_SETTING_KEY,
  SESSION_IDLE_LIFETIME_MS,
  SESSION_MAX_LIFETIME_MS,
  ensureServerPassword,
  hashToken,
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

  test("every wrong password is refused alike, and the right one after them opens a session", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const password = (yield* ensureServerPassword()).generated ?? "";
        const refusals: string[] = [];
        for (let attempt = 0; attempt < 12; attempt += 1) {
          const refused = yield* Effect.flip(sessions.open(`wrong-${attempt}`));
          refusals.push(refused.reason);
        }
        const opened = yield* Effect.result(sessions.open(password));
        return { refusals, opened: opened._tag, size: yield* sessions.size };
      }),
    );
    expect(outcome).toEqual({
      refusals: Array.from({ length: 12 }, () => "invalid_password"),
      opened: "Success",
      size: 1,
    });
  });

  test("two sign-ins with the right password at once both open a session, beside a wrong one", async () => {
    const root = newRoot();
    const outcome = await withRoot(
      root,
      Effect.gen(function* () {
        const sessions = yield* BrowserSessions;
        const password = (yield* ensureServerPassword()).generated ?? "";
        // Three checks at once and no more: each is argon2id at 64 MiB, and this suite runs
        // under a 1 GB cap beside the rest of the server's tests.
        const opened = yield* Effect.forEach(
          [password, password, "wrong"],
          (attempt) =>
            Effect.map(
              Effect.result(sessions.open(attempt)),
              (result): string => result._tag,
            ),
          { concurrency: "unbounded" },
        );
        return { opened, size: yield* sessions.size };
      }),
    );
    expect(outcome).toEqual({
      opened: ["Success", "Success", "Failure"],
      size: 2,
    });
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
