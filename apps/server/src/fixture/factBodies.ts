/**
 * Facts in a test's expectations (surface tree ST4): a fact is printed with its id, which the
 * store mints, so a test that writes facts by their words compares prompts with every
 * `[fact_…]` id read as `[id]` — {@link idsOut} on what was sent, {@link bodiesBlock} and
 * {@link bodiesChanged} for what is expected.
 */
import type { GivenFact } from "@bit/contracts";
import { factsBlock, factsChangedMessage } from "@bit/prompts";

/** Every fact id in a text, as `[id]`. */
export const idsOut = (text: string): string =>
  text.replace(/\[fact_[A-Za-z0-9_-]+\]/gu, "[id]");

const given = (bodies: readonly string[]): readonly GivenFact[] =>
  bodies.map((body) => ({
    id: "id",
    body,
    nodePath: null,
    contradicted: null,
  }));

/** The facts block for whole-target facts by their words; a worker's form with `below`. */
export const bodiesBlock = (
  bodies: readonly string[],
  below?: number,
): string =>
  below === undefined
    ? factsBlock(given(bodies))
    : factsBlock({ given: given(bodies), below });

/** The goal agent's `facts-changed` message for whole-target facts by their words. */
export const bodiesChanged = (
  bodies: readonly string[],
  first = false,
): string => factsChangedMessage(given(bodies), first);
