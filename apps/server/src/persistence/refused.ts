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
