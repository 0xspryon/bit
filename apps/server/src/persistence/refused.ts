/**
 * What a refused worker recorded (round workerfb1, migration `0072`): `attempts.checked` holds
 * what was found of its run, and with the answer `refused` its Negative and Inconclusive, the
 * end's verdict and the observations alike, count for nothing. A positive always counts.
 *
 * Nothing is hidden: its observations stay in every list, marked (`workerRefused`). As SQL
 * here, for each statement that takes a no for an answer; `isRefused` in the contracts is the
 * same rule in TypeScript.
 */

/** An attempt whose model refused; `id` is the outer statement's column. */
export const REFUSED_ATTEMPT_SQL = (id: string): string =>
  `EXISTS (SELECT 1 FROM attempts AS refused
     WHERE refused.id = ${id}
       AND json_extract(refused.checked, '$.answer') = 'refused')`;

/** An observation that counts for nothing because its worker refused; `o` is its table. */
export const REFUSED_OBSERVATION_SQL = (o: string): string =>
  `(${o}.outcome <> 'positive' AND ${REFUSED_ATTEMPT_SQL(`${o}.attempt_id`)})`;

/**
 * An attempt whose Inconclusive no longer counts: the fallback worker ran after it in the
 * same chain run, was not refused and ended Negative itself (operator, 2026-12-31). A
 * fallback runs only because no worker before it could answer, and it does the whole intent.
 *
 * Never one that claimed a positive nobody could check (`unchecked.ts`): that is a claim, not
 * a test that did not finish, and the No leaves it standing.
 */
export const SETTLED_BY_FALLBACK_SQL = (id: string): string =>
  `(EXISTS (SELECT 1 FROM attempts AS earlier JOIN attempts AS fallback
        ON fallback.intent_id = earlier.intent_id
       AND fallback.chain_run = earlier.chain_run
       AND fallback.started_at >= earlier.started_at AND fallback.id <> earlier.id
      WHERE earlier.id = ${id} AND fallback.end_verdict = 'negative'
        AND json_extract(fallback.worker, '$.from') = 'fallback'
        AND json_extract(fallback.checked, '$.answer') IS NOT 'refused')
    AND NOT EXISTS (SELECT 1 FROM observation_triage AS claimed
      WHERE claimed.attempt_id = ${id}
        AND claimed.status = 'pending' AND claimed.unchecked_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM report_submissions AS claimed
      WHERE claimed.attempt_id = ${id}
        AND claimed.state = 'review_failed' AND claimed.unchecked_at IS NOT NULL))`;
