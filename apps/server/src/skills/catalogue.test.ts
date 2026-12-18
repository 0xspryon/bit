import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { BIT_SKILLS } from "./catalogue";
import { makeBitSkills } from "./skillStore";

const base = mkdtempSync(join(tmpdir(), "bit-skills-catalogue-"));
const unlock = (path: string): void => {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return;
  chmodSync(path, info.isDirectory() ? 0o755 : 0o644);
  if (info.isDirectory())
    for (const name of readdirSync(path)) unlock(join(path, name));
};
afterAll(() => {
  unlock(base);
  rmSync(base, { recursive: true, force: true });
});

describe("closing-a-draft (thin briefing 10)", () => {
  const skill = BIT_SKILLS.find((entry) => entry.name === "closing-a-draft");

  test("is bit's skill for close_draft, saying when to open it", () => {
    expect(skill?.requiredTools).toEqual(["close_draft"]);
    expect(skill?.description).toBe(
      "Use before calling close_draft: how to write a closure reason that closes only this draft.",
    );
  });

  test("says what a reason must name, what it must not be, and what a closure is not", () => {
    const body = skill?.body ?? "";
    // The instruction itself, not the example ("It does not cover customer accounts…").
    expect(body).toMatch(
      /name what the closure \*\*does not cover\*\*: other actors, endpoints, methods, conditions/u,
    );
    expect(body).toContain("not promising");
    expect(body).toContain("not a test result");
    expect(body).toContain("reopen");
  });

  test("only the main agent is handed it: no other role can call close_draft", async () => {
    const skills = await Effect.runPromise(
      makeBitSkills({ directory: join(base, "skills") }),
    );
    const names = async (role: Parameters<typeof skills.forRole>[0]) =>
      (await Effect.runPromise(skills.forRole(role))).map((s) => s.name);
    expect(await names("main")).toContain("closing-a-draft");
    for (const role of ["challenger", "goal", "worker", "importer"] as const)
      expect(await names(role)).not.toContain("closing-a-draft");
  });
});

describe("decode-encoded-value (encv D6)", () => {
  const skill = BIT_SKILLS.find(
    (entry) => entry.name === "decode-encoded-value",
  );
  const body = (skill?.body ?? "").replace(/\s+/g, " ");

  test("an opaque value is recorded with the result line no structure found, after three samples at most, with no generator attack (fup, F-N5)", () => {
    for (const needle of [
      "Stop after the steps above: that is a result, not a failure.",
      "Three samples are enough",
      "Do not try to recover a random generator's state or brute-force a seed or a clock",
      "Never invent a structure.",
      'Record it as **one** observation, not one per check, whose `result_line` is the words "no structure found" and nothing else.',
      "What you sampled and checked goes in its interpretation, not in that line.",
    ])
      expect(body).toContain(needle);
  });

  test("the outcome says whether the intent's claim held, in what to record and for an opaque value (fuq, R1-L4)", () => {
    for (const needle of [
      "The outcome says whether your intent's claim held — what a yes to its question asserts — never whether you found a weakness.",
      "Record the claim as your intent states it, in its own direction.",
      "supports a claim that it can be forged or swapped, and refutes a claim that it is bound to its account: positive for the first, negative for the second",
      '"no structure found" supports a claim that the value cannot be read or forged from what a client sees, and does not support a claim that it can.',
    ])
      expect(body).toContain(needle);
    expect(body).not.toContain(
      "to act as another account you hold is a positive",
    );
  });

  test("a JWT's HMAC secret is tried offline against a small list by default; guessing against the target needs a fact (fun, R1-L3)", () => {
    for (const needle of [
      "a few hundred entries at most, never a generated or brute-forced space",
      "This is allowed unless an operator fact forbids it, because it sends nothing to the target.",
      "Sending guesses to the target is not: that needs a fact that allows it.",
      "Guess or brute-force anything against the target unless a fact allows it",
    ])
      expect(body).toContain(needle);
    expect(body).not.toContain("only if the facts allow guessing");
  });

  test("a cookie a script stored counts too, read whole, not through a comment filter (fun, F-N4)", () => {
    expect(body).toContain(
      "A cookie a script stored for you counts too: read the jar whole or the response's `Set-Cookie` headers, because a jar file marks an HttpOnly cookie with a leading `#` that a comment filter hides.",
    );
  });
});
