/**
 * Free text — a reason, a refusal's detail, bit's own sentence for why a worker could not be
 * woken — put in brackets inside a sentence of bit's: its closing full stop dropped, so the
 * sentence never reads ".)." or ".)," (F6c review 2, R2-n4: "(The agent 'worker-plain' is a
 * challenger agent, not a worker.).").
 */
export const inBrackets = (words: string): string =>
  `(${words.replace(/[.\s]+$/u, "")})`;
