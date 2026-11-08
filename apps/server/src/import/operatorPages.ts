/**
 * The pages an operator's message names, as the importer's toolkit may cite them.
 *
 * Moved out of `import/importerPrompt.ts` when the importer's text became editable data
 * (goal-loop slice 3, `@bit/prompts`): this is not text bit sends but a rule about what the
 * operator typed, and it stays with the importer's service.
 */

/**
 * The pages an operator's message is *about*, in the order they were typed.
 *
 * **A URL becomes citable only when the message is about it, not when it merely contains
 * it.** The list this feeds is what the importer's toolkit checks every `source_url`
 * against (`progress.pageOf`), so anything that reaches it is a page an entry may be
 * blamed on. A URL anywhere in the text would let a pasted program page choose that list:
 * an operator pasting a scope section brings its links with it, and an instruction in the
 * same paste can then ask the model to cite one of them — the forgery the toolkit's refusal
 * exists to stop, arriving through the operator's own paste. So:
 *
 * - **A page stands alone on its own line**, after trimming. A message that is nothing but
 *   a URL is the same case. A URL inside prose, a table row or a pasted document is not
 *   taken: the operator typing a page on its own line is choosing it, and a paste that
 *   happens to mention one is not.
 * - **`http` and `https` only**, because those are what a page reader fetches and what the
 *   create-target form accepts.
 * - **No userinfo.** `https://hackerone.com@evil.example/acme` is a page on `evil.example`
 *   whose first characters read as another host. It has no legitimate use here and exists
 *   only to spoof the prefix an operator glances at, so it is refused outright rather than
 *   cleaned.
 * - Trailing sentence punctuation is not part of an address — a line reading
 *   "https://acme.test/policy." means the page — and neither are the brackets it sat in.
 *
 * What this returns is the operator's own text, never a model's: it is called on the message
 * the route accepted and on nothing else. The cap on how many an import holds is
 * `progress.addLinks`'s, not this function's.
 */
export const operatorPages = (text: string): readonly string[] => {
  const found: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const candidate = line
      .trim()
      .replace(/^[(<[]+/, "")
      .replace(/[.,;:!?)\]}>]+$/, "");
    if (!/^https?:\/\/\S+$/i.test(candidate)) continue;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (parsed.username !== "" || parsed.password !== "") continue;
    if (parsed.hostname === "") continue;
    if (!found.includes(candidate)) found.push(candidate);
  }
  return found;
};
