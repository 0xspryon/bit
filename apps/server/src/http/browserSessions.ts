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
import { isLoopbackAddress } from "./networkReach";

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
 * **Decided before the check, not after it** (lan review H1). The check is argon2, which
 * awaits; a count read before it and written after it let forty concurrent guesses all see
 * "no failures yet" and all be checked. So an attempt is admitted and **counted as a
 * failure before its password is checked**, in one synchronous step with nothing awaited
 * between the read and the write; a success then clears the address. On top of that, at
 * most one check per address is in flight ({@link MAX_CHECKS_PER_ADDRESS}) and at most
 * {@link MAX_CHECKS_IN_FLIGHT} in all, so a flood from many addresses cannot keep this
 * machine's CPU (and argon2's 64 MiB per check) busy: over either cap the answer is
 * `throttled` at once, nothing checked and nothing counted.
 *
 * **Keyed by where a guess comes from** ({@link failureKey}): an IPv4 address alone; an
 * IPv6 peer by its /64, since a host on a SLAAC network picks addresses inside its /64 at
 * will (lan review L1); and every loopback address as one key, since a local process can
 * bind any of 127.0.0.0/8.
 *
 * **Loopback is capped at {@link LOOPBACK_MAX_LOCKOUT_MS}** (lan review L2): the operator
 * on this PC waits at most that long after their own typos, never the five minutes. Why
 * it still holds against a local guesser, and what it does not do, is on that constant.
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

/**
 * The longest a loopback lockout lasts: thirty seconds, never doubled (lan review L2).
 *
 * Why this and not the network's five minutes: the operator on this PC must never be locked
 * out of their own bit for long, and a local process could otherwise hold `127.0.0.1` at
 * five minutes by sending one wrong password each time the lockout lapses.
 *
 * Why it still holds against a local guesser — bit's agents run on this machine, so one is
 * not hypothetical:
 *
 * - **One key for all of loopback.** 127.0.0.0/8 and `::1` are one count, so a local
 *   process cannot rotate source addresses for five free guesses each (16 million of them).
 * - **One check at a time**, and five free, then one every thirty seconds: at most
 *   5 + 2,880 guesses a day. A generated password (~124 bits) is out of reach at any rate;
 *   an operator-chosen one should be long, which `docs/release.md` says.
 * - A process running as the operator's user that can read the config folder has the
 *   argon2 hash in `control.sqlite` and needs no online guessing at all: the slow-down is
 *   not the boundary against that one, the folder's permissions and the agents' confinement
 *   are.
 *
 * What it does not do: a local guesser that re-arms the lockout the moment it lapses keeps
 * the operator's local *sign-in* refused for as long as it runs, thirty seconds at a time.
 * Nothing at the same address can be told apart from it. What the operator has then: a
 * browser already signed in stays signed in (the lockout touches sign-in only), the refusal
 * says wrong passwords came from this machine — which on the operator's own PC means
 * something local is guessing — and stopping it, or restarting bit, clears the count.
 */
export const LOOPBACK_MAX_LOCKOUT_MS = FIRST_LOCKOUT_MS;

/** Checks in flight for one address (one {@link failureKey}): a person types one password at a time. */
export const MAX_CHECKS_PER_ADDRESS = 1;

/**
 * Password checks in flight across every address. Each is argon2id at 64 MiB and tens of
 * milliseconds of CPU; two keeps a flood from many addresses to two cores and 128 MiB.
 */
export const MAX_CHECKS_IN_FLIGHT = 2;

/** What a refusal over either in-flight cap tells the client to wait: a second. */
export const BUSY_RETRY_SECONDS = 1;

/**
 * How long the address is locked out after its `count`-th failure in a row; on loopback,
 * never more than {@link LOOPBACK_MAX_LOCKOUT_MS}.
 */
export const lockoutAfter = (count: number, loopback = false): number => {
  if (count < FREE_FAILURES) return 0;
  const doubled = Math.min(
    MAX_LOCKOUT_MS,
    FIRST_LOCKOUT_MS * 2 ** (count - FREE_FAILURES),
  );
  return loopback ? Math.min(LOOPBACK_MAX_LOCKOUT_MS, doubled) : doubled;
};

/** Every loopback peer's one failure count. */
export const LOOPBACK_FAILURE_KEY = "loopback";

/** An IPv6 address as its eight groups, lowercase and unpadded; `undefined` when it is not one. */
const ipv6Groups = (address: string): readonly string[] | undefined => {
  let text = (address.split("%")[0] ?? address).toLowerCase();
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(text);
  if (v4 !== null) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
    ];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const part = (half: string | undefined) =>
    half === undefined || half === "" ? [] : half.split(":");
  const head = part(halves[0]);
  const tail = part(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return undefined;
  const groups = [
    ...head,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...tail,
  ];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/u.test(group)))
    return undefined;
  return groups.map((group) => Number.parseInt(group, 16).toString(16));
};

/**
 * Whose failures an attempt from `peer` counts toward (lan review L1, L2): every loopback
 * address is {@link LOOPBACK_FAILURE_KEY}; an IPv4 address (plain or IPv4-mapped) is
 * itself; an IPv6 address is its /64. A peer the listener saw no address for is one key,
 * `unknown`.
 */
export const failureKey = (peer: string | undefined): string => {
  if (peer === undefined) return "unknown";
  if (isLoopbackAddress(peer)) return LOOPBACK_FAILURE_KEY;
  const lower = peer.toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(lower);
  if (mapped?.[1] !== undefined) return mapped[1];
  if (!lower.includes(":")) return lower;
  const groups = ipv6Groups(lower);
  return groups === undefined ? lower : `${groups.slice(0, 4).join(":")}::/64`;
};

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
  /** Failed logins per {@link failureKey} (see {@link FREE_FAILURES}). */
  const failures = new Map<string, Failures>();
  /** Keys with a password check in flight ({@link MAX_CHECKS_PER_ADDRESS}). */
  const checking = new Map<string, number>();
  /** Checks in flight across every key ({@link MAX_CHECKS_IN_FLIGHT}). */
  let inFlight = 0;

  // Rows past their end go at start; the rest go as they are resolved.
  yield* stored
    .deleteExpired(yield* Clock.currentTimeMillis, SESSION_IDLE_LIFETIME_MS)
    .pipe(Effect.orDie);

  const forgetStale = (now: number) => {
    for (const [key, entry] of failures) {
      if (entry.lastAt + FAILURE_MEMORY_MS <= now && entry.lockedUntil <= now) {
        failures.delete(key);
      }
    }
  };

  /** The refusal for an address that may not try now; `undefined` when it may. */
  const refusalFor = (key: string, now: number): SessionRefused | undefined => {
    const before = failures.get(key);
    if (before !== undefined && before.lockedUntil > now) {
      const seconds = Math.ceil((before.lockedUntil - now) / 1000);
      return new SessionRefused({
        reason: "throttled",
        detail: `${String(before.count)} wrong passwords from this address; no password is checked from it for ${String(seconds)} s`,
        retryAfterSeconds: seconds,
      });
    }
    if ((checking.get(key) ?? 0) >= MAX_CHECKS_PER_ADDRESS) {
      return new SessionRefused({
        reason: "throttled",
        detail:
          "a password from this address is being checked; one is checked at a time",
        retryAfterSeconds: BUSY_RETRY_SECONDS,
      });
    }
    if (inFlight >= MAX_CHECKS_IN_FLIGHT) {
      return new SessionRefused({
        reason: "throttled",
        detail: "the server is checking other passwords; try again in a moment",
        retryAfterSeconds: BUSY_RETRY_SECONDS,
      });
    }
    return undefined;
  };

  /**
   * Admits one attempt or refuses it, **synchronously**: the read of the address's count and
   * the write that reserves this attempt as a failure have nothing awaited between them, so
   * concurrent attempts cannot all read the same count (lan review H1). An admitted attempt
   * starts its check at once; the slots it holds are given back when the check settles,
   * whatever happens to the request that asked for it, since the argon2 work runs on until
   * then either way.
   */
  const admit = (
    key: string,
    loopback: boolean,
    now: number,
    password: string,
    hash: string,
  ):
    | { readonly _tag: "Refused"; readonly refusal: SessionRefused }
    | { readonly _tag: "Checking"; readonly accepted: Promise<boolean> } => {
    forgetStale(now);
    const refusal = refusalFor(key, now);
    if (refusal !== undefined) return { _tag: "Refused", refusal };
    // Counted as a failure before it is checked; a success clears the address.
    const count = (failures.get(key)?.count ?? 0) + 1;
    failures.set(key, {
      count,
      lastAt: now,
      lockedUntil: now + lockoutAfter(count, loopback),
    });
    checking.set(key, (checking.get(key) ?? 0) + 1);
    inFlight += 1;
    const accepted = Bun.password
      .verify(password, hash)
      .catch(() => false)
      .finally(() => {
        inFlight -= 1;
        const left = (checking.get(key) ?? 1) - 1;
        if (left <= 0) checking.delete(key);
        else checking.set(key, left);
      });
    return { _tag: "Checking", accepted };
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
    const key = failureKey(peer);
    const loopback = isLoopbackAddress(peer);
    // Refused early, before the stored hash is read, when the answer is already no; the
    // decision that counts is `admit`'s, which asks again.
    const early = refusalFor(key, yield* Clock.currentTimeMillis);
    if (early !== undefined) return yield* early;
    const hash = configuredHash ?? (yield* fleet.setting(PASSWORD_SETTING_KEY));
    if (hash === undefined || hash.length === 0) {
      return yield* new SessionRefused({
        reason: "no_password_set",
        detail:
          "this installation has no server password recorded; restart the server so it can generate one, or set BIT_PASSWORD",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    const admitted = yield* Effect.sync(() =>
      admit(key, loopback, now, password, hash),
    );
    if (admitted._tag === "Refused") return yield* admitted.refusal;
    const accepted = yield* Effect.promise(() => admitted.accepted);
    if (!accepted) {
      return yield* new SessionRefused({
        reason: "invalid_password",
        detail: "that password was refused and no session was created",
      });
    }
    failures.delete(key);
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
