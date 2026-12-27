/**
 * Another's words inside a text of bit's: on one line, cut, bit's own tag harmless.
 *
 * Browser-safe.
 */
import { cutToLine } from "./task";
import { neutraliseTag } from "./template";

/** How much of another agent's, a harness's or a provider's words a text quotes. */
const QUOTED_MAX = 600;

export const quoted = (words: string): string =>
  `"${neutraliseTag(cutToLine(words, QUOTED_MAX))}"`;

/** The same as a sentence's end: no second stop after words that bring their own. */
export const quotedEnd = (words: string): string => {
  const said = quoted(words);
  return /[.!?…]"$/.test(said) ? said : `${said}.`;
};
