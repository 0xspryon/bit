/**
 * Which harnesses a server drives, read from the environment.
 *
 * There used to be a `WORKER_MODEL` constant here: one provider-and-model pair, pinned,
 * because there was one harness and no picker. Both halves of that have moved. The model a
 * run gets when it names none belongs to the **instance** — `HarnessInstance.defaultModel`
 * — because `openai/gpt-5.6-luna` is not a thing Claude Code could run and a single
 * constant would have had to be wrong for one of them. What is left here is the smaller
 * question that is genuinely the deployment's: *which harnesses*.
 *
 * It stays a module of its own rather than an `if` in `main.ts` because the mapping from an
 * environment variable to a set of drivers is a decision with a backward-compatibility
 * obligation in it — see {@link harnessSelection} on `HARNESS=0` and on an unset variable
 * — and because the test for it should not have to build a server.
 *
 * **Which harness a *run* uses is no longer this module's business.** That is
 * `harness/resolver.ts`, in front of `AgentHarness`, and this is only the list of
 * candidates it is handed. The distinction matters: this answers "what did the operator
 * configure", and the resolver answers "which of those came up and which one does this run
 * get".
 */
import { CLAUDE_CODE_DRIVER, type DriverKind } from "../harness/identity";

/**
 * The slugs {@link harnessSelection} accepts, in the order a server tries them. Pi is not
 * here: a Pi instance comes only from the instance file (`main.ts`, `piCandidate`).
 */
export const KNOWN_DRIVERS: readonly DriverKind[] = [CLAUDE_CODE_DRIVER];

/** What `HARNESS` asked for. */
export interface HarnessSelection {
  /**
   * The drivers to configure, in preference order.
   *
   * Order is load-bearing: the resolver's default instance is the first *ready* one, so
   * the list's order is how an operator says which harness an unqualified run should land
   * on (the instance file orders its entries the same way).
   */
  readonly drivers: readonly DriverKind[];
  /**
   * Entries this build does not recognise, kept rather than dropped.
   *
   * A typo must be reported by name. Silently configuring the drivers that *were* spelled
   * correctly and saying nothing about the one that was not is how an operator ends up
   * reading evidence from an agent they did not name.
   */
  readonly unknown: readonly string[];
  /** `HARNESS=0`: no harness at all, and every start refused by name. */
  readonly off: boolean;
}

/**
 * Reads `HARNESS` into a selection.
 *
 * The value arrives already split and checked: `@bit/env` reads the variable as a
 * comma-separated list of `HARNESS_CHOICES`, and **an entry this build does not have stops
 * startup** there, naming it. Not a silent fallback: a typo in a deployment variable that
 * quietly ran a different agent than the operator named is the kind of thing nobody finds
 * until they read the evidence. A test keeps that list equal to {@link KNOWN_DRIVERS} and
 * `0`.
 *
 * - **unset** → **every driver this build has** (today: Claude Code). A harness that will
 *   not start stays visible in the picker with its reason (`harness/resolver.ts`).
 * - **`0`** → no harness. Kept exactly as it was: the server boots, serves, sweeps and
 *   reconciles, and refuses every start by name.
 * - **a list of driver slugs** → those harnesses, in that order, deduplicated. A single
 *   slug is the one-element case, so a deployment that set `HARNESS=claude-code` gets
 *   exactly what it got before.
 * - **anything unrecognised** → kept in {@link HarnessSelection.unknown} and reported. The
 *   loader refuses such a value first, so from `main.ts` this is unreachable; it stays so
 *   that a caller handing in a list from somewhere else is still told rather than ignored.
 *
 * `0` anywhere in a list wins and turns the whole thing off, because "no harness" and "this
 * harness" cannot both be meant and the safe reading of a contradiction is the one that
 * runs nothing.
 */
export const harnessSelection = (
  value: readonly string[] | undefined,
): HarnessSelection => {
  const asked = (value ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (asked.length === 0) {
    return { drivers: KNOWN_DRIVERS, unknown: [], off: false };
  }
  if (asked.includes("0")) {
    return { drivers: [], unknown: [], off: true };
  }
  const drivers: DriverKind[] = [];
  const unknown: string[] = [];
  for (const entry of asked) {
    const known = KNOWN_DRIVERS.find((driver) => driver === entry);
    if (known === undefined) {
      if (!unknown.includes(entry)) unknown.push(entry);
    } else if (!drivers.includes(known)) {
      drivers.push(known);
    }
  }
  return { drivers, unknown, off: false };
};

/** One line for the startup log, so what a server drives is never inferred from silence. */
export const renderSelection = (selection: HarnessSelection): string =>
  selection.off
    ? "none (HARNESS=0) — every run is refused"
    : selection.drivers.length === 0
      ? `none — HARNESS names only ${selection.unknown.map((entry) => `'${entry}'`).join(", ")}, and this build has ${[...KNOWN_DRIVERS, "0"].join(", ")}`
      : `${selection.drivers.join(", ")}${
          selection.unknown.length === 0
            ? ""
            : ` (ignoring ${selection.unknown.map((entry) => `'${entry}'`).join(", ")}, which this build does not have)`
        }`;
