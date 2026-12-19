/**
 * Browser session tokens, and the server password they are exchanged for.
 *
 * **Two registries, not one with a flag.** This registry and `mcp/credentials.ts`'s map are
 * separate services with separate token spaces and separate resolvers. An MCP bearer
 * cannot open a browser session and a session token cannot satisfy `/api/v1/mcp`, and
 * that is true by construction rather than by a `kind` column somebody could forget to
 * check. The two authorities are genuinely different things: an MCP credential is bound
 * to one {target, intent, attempt, worker, harness session} and carries a write fence,
 * while a browser session is one operator sitting at one machine with no attempt behind
 * it at all. Giving them one table would mean every call site had to re-derive which of
 * those it was holding.
 *
 * **Sessions are stored, so a restart does not sign the operator out** (round "lan",
 * 2026-12-19; they were in memory until then, and every restart, upgrade and closed tab
 * meant signing in again — the operator chose to stay signed in). They live in
 * `control.sqlite`'s `browser_sessions` (control migration `0002`), and what is stored is
 * the token's **SHA-256 only**: the plaintext exists in the one response that delivers it
 * and in the browser that keeps it, so a copy of the database file — a backup, a stolen
 * disk — holds no bearer a request could present. A token is 256 random bits, so a plain
 * hash is enough; a slow KDF guards low-entropy secrets, which this is not.
 *
 * A session ends {@link SESSION_IDLE_LIFETIME_MS} after its last use and
 * {@link SESSION_MAX_LIFETIME_MS} after it was issued, whichever is first; signing out
 * deletes its row; **a password change deletes every row** (`FleetStore.setSetting`), and
 * so does `bit restore` for the restored file (`persistence/backups.ts`).
 *
 * **The password is generated, hashed and printed once.** On the first boot against a
 * fleet root, {@link ensureServerPassword} mints a high-entropy password, stores
 * `Bun.password`'s argon2id hash of it in the `settings` table, and hands the plaintext
 * back exactly once so the entrypoint can print it. Nothing can print it again, because
 * nothing keeps it: the hash is what is stored, and there is no reverse.
 *
 * **Failed logins are slowed down per address** ({@link FREE_FAILURES} and below): with
 * `BIT_HOST` set, the password is reachable from the whole network.
 */
import { rmSync } from "node:fs";

import { SessionRefused } from "@bit/contracts";
import { Clock, Context, Effect, Layer, Redacted } from "effect";

import { FleetStore, PASSWORD_SETTING_KEY } from "../persistence/fleet";
import type { DatabaseError } from "../persistence/sql";

export { PASSWORD_SETTING_KEY };

/** Thirty days since the session was last used: a tablet left for a month signs in again. */
export const SESSION_IDLE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** Ninety days since it was issued, however often it is used: no session is for ever. */
export const SESSION_MAX_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * How stale the stored last use may get before a request writes it again: an hour. Every
 * browser request resolves its bearer, and a write per request would take the control
 * file's write lock on every page load and every live-transcript reconnect. Against a
 * thirty-day idle limit, an hour's lag is noise.
 */
export const LAST_USE_WRITE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Failed logins: a few free, then the address is refused for a while (round "lan").
 *
 * With `BIT_HOST` set the password is reachable by anybody on the network, so repeated
 * wrong passwords from one address lock that address out: after {@link FREE_FAILURES}, for
 * {@link FIRST_LOCKOUT_MS}, doubling with every further failure up to
 * {@link MAX_LOCKOUT_MS}. While locked out an attempt is refused **without the password
 * being checked**, so guessing faster gains nothing. A success clears the address, and
 * {@link FAILURE_MEMORY_MS} without a failure forgets it.
 *
 * In memory, deliberately: a restart forgets it, which costs an attacker nothing they did
 * not already have (a generated password is ~124 bits), and it can never lock the operator
 * out of their own machine for more than five minutes. It applies on loopback too: an agent
 * on this machine is a peer like any other.
 */
export const FREE_FAILURES = 5;
export const FIRST_LOCKOUT_MS = 30 * 1000;
export const MAX_LOCKOUT_MS = 5 * 60 * 1000;
export const FAILURE_MEMORY_MS = 15 * 60 * 1000;

/** How long the address is locked out after its `count`-th failure in a row. */
export const lockoutAfter = (count: number): number =>
  count < FREE_FAILURES
    ? 0
    : Math.min(MAX_LOCKOUT_MS, FIRST_LOCKOUT_MS * 2 ** (count - FREE_FAILURES));

/**
 * The alphabet a generated password is drawn from.
 *
 * Lowercase letters and digits with `l`, `i`, `o`, `0` and `1` removed, because this
 * string is read off a terminal and typed into a browser by a human. 31 symbols over 25
 * characters is about 124 bits, which is why there is no complexity rule and no
 * expiry: it is a machine-generated secret, not a memorised one.
 */
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const PASSWORD_GROUPS = 5;
const PASSWORD_GROUP_LENGTH = 5;

const generatePassword = (): string => {
  const bytes = crypto.getRandomValues(
    new Uint8Array(PASSWORD_GROUPS * PASSWORD_GROUP_LENGTH),
  );
  const characters = Array.from(
    bytes,
    (byte) => PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length] ?? "x",
  );
  const groups: string[] = [];
  for (let index = 0; index < PASSWORD_GROUPS; index += 1) {
    groups.push(
      characters
        .slice(
          index * PASSWORD_GROUP_LENGTH,
          (index + 1) * PASSWORD_GROUP_LENGTH,
        )
        .join(""),
    );
  }
  return groups.join("-");
};

const randomHex = (bytes: number): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** A token's SHA-256, hex: the only form of it `control.sqlite` ever holds. */
export const hashToken = (token: string): string =>
  new Bun.CryptoHasher("sha256").update(token).digest("hex");

/*
 * The configured password is read from `BIT_PASSWORD` by `@bit/env`, which **deletes it
 * from `process.env`** as it reads it, before `main.ts` can build anything that spawns a
 * child. That deletion and why it is the point — the child is an agent running
 * model-chosen shell commands, and `env` is a command — are on the catalogue's
 * `BIT_PASSWORD` entry. It used to be `takeConfiguredPassword` here.
 */

/** What the first boot produced, if it produced anything. */
export interface ServerPasswordState {
  /**
   * The plaintext, present only on the boot that generated it.
   *
   * `undefined` on every later boot, and whenever a password was configured — there is
   * nothing to print that the operator did not already set. A caller that wants to show
   * them a generated password after the fact cannot: nothing keeps it.
   */
  readonly generated: string | undefined;
  /**
   * Whether this call stored a new hash — and so ended every browser session. `false` when
   * the configured password is the one already stored: a `BIT_PASSWORD` kept in `bit.env`
   * is read on every start, and re-hashing it each time would sign the operator out on
   * every restart (round "lan").
   */
  readonly changed: boolean;
}

/**
 * Makes sure a password is in play.
 *
 * **A configured password becomes the stored one** (release design §3, 2026-12-18; until
 * then it won on every boot and was never stored). Set: unless it is the password already
 * stored, its argon2id hash replaces whatever `control.sqlite` holds — which ends every
 * browser session — so `BIT_PASSWORD=… bit start` once is enough and later starts without
 * it keep that password; the same is how a forgotten password is reset. Unset: the stored
 * hash stays. Nothing stored and nothing set: one is generated, stored as a hash and handed
 * back once.
 *
 * Without one, idempotent: a second call finds the row and generates nothing. There is
 * deliberately no reset path but the variable.
 */
export const ensureServerPassword = (
  configured?: string | undefined,
  options: {
    /**
     * The file `bit start` handed `configured` over in (`PASSWORD_HANDOFF_FILE`), deleted
     * **after** its hash is stored: a boot that fails before then leaves it, so the
     * password is not lost with the boot (release review L2).
     */
    readonly handedOff?: string | undefined;
  } = {},
): Effect.Effect<ServerPasswordState, DatabaseError, FleetStore> =>
  Effect.gen(function* () {
    const fleet = yield* FleetStore;
    const existing = yield* fleet.setting(PASSWORD_SETTING_KEY);
    const stored = existing !== undefined && existing.length > 0;
    if (configured !== undefined) {
      const same =
        stored &&
        (yield* Effect.promise(() =>
          Bun.password.verify(configured, existing).catch(() => false),
        ));
      if (!same) {
        const hash = yield* Effect.promise(() =>
          Bun.password.hash(configured, { algorithm: "argon2id" }),
        );
        yield* fleet.setSetting(PASSWORD_SETTING_KEY, hash);
      }
      const handedOff = options.handedOff;
      if (handedOff !== undefined) {
        yield* Effect.sync(() => {
          rmSync(handedOff, { force: true });
        });
      }
      return {
        generated: undefined,
        changed: !same,
      } satisfies ServerPasswordState;
    }
    if (stored) {
      return {
        generated: undefined,
        changed: false,
      } satisfies ServerPasswordState;
    }
    const password = generatePassword();
    const hash = yield* Effect.promise(() =>
      Bun.password.hash(password, { algorithm: "argon2id" }),
    );
    yield* fleet.setSetting(PASSWORD_SETTING_KEY, hash);
    return { generated: password, changed: true } satisfies ServerPasswordState;
  });

/** One granted session. Holds no password and no secret beyond its own id. */
export interface BrowserSession {
  readonly sessionId: string;
  readonly issuedAt: number;
  /** When it ends if it is not used again: the idle limit or the hard end, the earlier. */
  readonly expiresAt: number;
}

/**
 * What resolving a bearer found.
 *
 * `Expired` is distinguished from `Unknown` so the Connect screen can say "your session
 * ended" rather than showing a bare form. An expired row is deleted when it is resolved,
 * so the second lookup of the same token reports `Unknown` — the registry does not keep a
 * list of everybody who has ever timed out.
 */
export type SessionLookup =
  | { readonly _tag: "Active"; readonly session: BrowserSession }
  | { readonly _tag: "Expired" }
  | { readonly _tag: "Unknown" };

export interface IssuedSession {
  /** Held in memory only, for the one response that delivers it. */
  readonly token: Redacted.Redacted<string>;
  readonly session: BrowserSession;
}

interface Failures {
  readonly count: number;
  readonly lastAt: number;
  readonly lockedUntil: number;
}

/** A stored row as the guard hands it on: its end is the earlier of the two limits. */
const sessionOf = (row: {
  readonly sessionId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly lastUsedAt: number;
}): BrowserSession => ({
  sessionId: row.sessionId,
  issuedAt: row.issuedAt,
  expiresAt: Math.min(row.expiresAt, row.lastUsedAt + SESSION_IDLE_LIFETIME_MS),
});

const makeSessions = Effect.fnUntraced(function* (
  configuredHash?: string | undefined,
) {
  const fleet = yield* FleetStore;
  const stored = fleet.browserSessions;
  /** Failed logins per peer address (see {@link FREE_FAILURES}). */
  const failures = new Map<string, Failures>();

  // Rows past their end go at start; the rest go as they are resolved.
  yield* stored
    .deleteExpired(yield* Clock.currentTimeMillis, SESSION_IDLE_LIFETIME_MS)
    .pipe(Effect.orDie);

  const forgetStale = (now: number) => {
    for (const [address, entry] of failures) {
      if (entry.lastAt + FAILURE_MEMORY_MS <= now && entry.lockedUntil <= now) {
        failures.delete(address);
      }
    }
  };

  /**
   * Verifies a password and mints a session, or refuses with a reason.
   *
   * **A configured password is held here; a stored one is read fresh each time.**
   * `layerWithPassword` (tests) hashes once; the stored hash is state something else may
   * change, so it is read from `settings` on every attempt.
   *
   * A missing or empty hash refuses every password rather than accepting any. That is
   * the fail-closed direction, and it is reachable — a fleet root whose `settings` row
   * was deleted by hand is exactly the case where "no password configured" must not mean
   * "no password required".
   */
  const open: BrowserSessions["Service"]["open"] = Effect.fn(
    "BrowserSessions.open",
  )(function* (password: string, peer?: string) {
    const address = peer ?? "unknown";
    const now = yield* Clock.currentTimeMillis;
    forgetStale(now);
    const before = failures.get(address);
    if (before !== undefined && before.lockedUntil > now) {
      const seconds = Math.ceil((before.lockedUntil - now) / 1000);
      return yield* new SessionRefused({
        reason: "throttled",
        detail: `${String(before.count)} wrong passwords from this address; no password is checked from it for ${String(seconds)} s`,
        retryAfterSeconds: seconds,
      });
    }
    const hash = configuredHash ?? (yield* fleet.setting(PASSWORD_SETTING_KEY));
    if (hash === undefined || hash.length === 0) {
      return yield* new SessionRefused({
        reason: "no_password_set",
        detail:
          "this installation has no server password recorded; restart the server so it can generate one, or set BIT_PASSWORD",
      });
    }
    const accepted = yield* Effect.promise(() =>
      Bun.password.verify(password, hash).catch(() => false),
    );
    if (!accepted) {
      const count = (before?.count ?? 0) + 1;
      failures.set(address, {
        count,
        lastAt: now,
        lockedUntil: now + lockoutAfter(count),
      });
      return yield* new SessionRefused({
        reason: "invalid_password",
        detail: "that password was refused and no session was created",
      });
    }
    failures.delete(address);
    const raw = randomHex(32);
    const row = {
      tokenHash: hashToken(raw),
      // Its own random bytes, not derived from the token: the id is handed to handlers
      // and may be logged, and must say nothing about the bearer.
      sessionId: `ses_${randomHex(8)}`,
      issuedAt: now,
      expiresAt: now + SESSION_MAX_LIFETIME_MS,
      lastUsedAt: now,
    };
    yield* stored.insert(row);
    return {
      token: Redacted.make(raw),
      session: sessionOf(row),
    } satisfies IssuedSession;
  });

  /**
   * A bearer's session, from the stored row. The last use is written only when the stored
   * one is {@link LAST_USE_WRITE_INTERVAL_MS} old or more; a row past either limit is
   * deleted and reported `Expired` once.
   */
  const resolve: BrowserSessions["Service"]["resolve"] = (token: string) =>
    Effect.gen(function* () {
      if (token.length === 0) return { _tag: "Unknown" } as const;
      const tokenHash = hashToken(token);
      const row = yield* stored.find(tokenHash);
      if (row === undefined) return { _tag: "Unknown" } as const;
      const now = yield* Clock.currentTimeMillis;
      if (
        row.expiresAt <= now ||
        row.lastUsedAt + SESSION_IDLE_LIFETIME_MS <= now
      ) {
        yield* stored.delete({ tokenHash });
        return { _tag: "Expired" } as const;
      }
      if (now - row.lastUsedAt >= LAST_USE_WRITE_INTERVAL_MS) {
        yield* stored.touch(tokenHash, now);
        return {
          _tag: "Active",
          session: sessionOf({ ...row, lastUsedAt: now }),
        } as const;
      }
      return { _tag: "Active", session: sessionOf(row) } as const;
    }).pipe(Effect.orDie);

  const close: BrowserSessions["Service"]["close"] = (token) =>
    stored
      .delete({ tokenHash: hashToken(Redacted.value(token)) })
      .pipe(Effect.orDie);

  const end: BrowserSessions["Service"]["end"] = (sessionId) =>
    stored.delete({ sessionId }).pipe(Effect.orDie);

  return BrowserSessions.of({
    open,
    resolve,
    close,
    end,
    size: stored.count().pipe(Effect.orDie),
  });
});

export class BrowserSessions extends Context.Service<
  BrowserSessions,
  {
    /**
     * Exchanges the server password for a session, or refuses with a typed reason. `peer`
     * is the address the request came from, for the slow-down of failed logins.
     */
    readonly open: (
      password: string,
      peer?: string,
    ) => Effect.Effect<IssuedSession, SessionRefused | DatabaseError>;
    /** Resolves a bearer, distinguishing an expired session from an unknown one. */
    readonly resolve: (token: string) => Effect.Effect<SessionLookup>;
    /** Ends one session early by its token. Idempotent. */
    readonly close: (token: Redacted.Redacted<string>) => Effect.Effect<void>;
    /** Ends one session by its id: signing out, from the session's own request. */
    readonly end: (sessionId: string) => Effect.Effect<void>;
    /** Stored sessions. Used by tests to prove nothing outlived its welcome. */
    readonly size: Effect.Effect<number>;
  }
>()("bit/http/BrowserSessions") {
  static readonly layer: Layer.Layer<BrowserSessions, never, FleetStore> =
    Layer.effect(BrowserSessions, makeSessions());

  /**
   * The registry over a fixed password rather than the stored one. Tests only since the
   * release: `main.ts` stores `BIT_PASSWORD` ({@link ensureServerPassword}) and reads it
   * through {@link layer} like a generated one. Sessions are stored as {@link layer}
   * stores them.
   */
  static readonly layerWithPassword = (
    password: string,
  ): Layer.Layer<BrowserSessions, never, FleetStore> =>
    Layer.effect(
      BrowserSessions,
      Effect.promise(() =>
        Bun.password.hash(password, { algorithm: "argon2id" }),
      ).pipe(Effect.flatMap((hash) => makeSessions(hash))),
    );
}
