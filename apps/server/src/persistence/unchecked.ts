/**
 * What bit gave up checking (round yolo1, migration `0071`): in YOLO mode, where nobody
 * answers, a positive or a report that could not be checked is tried once more and then marked
 * `unchecked_at`. Its status stays `pending`, or `review_failed`, so the operator can still
 * check it.
 *
 * It holds nothing back: its intent reaches an outcome. And it counts for nothing: where an
 * intent's outcome is derived, an unchecked positive stands as **inconclusive**, no finding
 * lists it and no goal closes on it. As SQL here, for every statement that reads outcomes.
 */

/** An observation whose own positive is unchecked; `id` is the outer statement's column. */
export const UNCHECKED_OBSERVATION_SQL = (id: string): string =>
  `EXISTS (SELECT 1 FROM observation_triage AS unchecked
     WHERE unchecked.observation_id = ${id} AND unchecked.subject = 'observation'
       AND unchecked.status = 'pending' AND unchecked.unchecked_at IS NOT NULL)`;

/**
 * An attempt whose Positive verdict rests on nothing that was checked: its own result is
 * unchecked, or one of its positives is and no other stands. `id` as above.
 */
export const UNCHECKED_ATTEMPT_SQL = (id: string): string =>
  `(EXISTS (SELECT 1 FROM observation_triage AS unchecked
      WHERE unchecked.attempt_id = ${id} AND unchecked.subject = 'result'
        AND unchecked.status = 'pending' AND unchecked.unchecked_at IS NOT NULL)
    OR (EXISTS (SELECT 1 FROM observation_triage AS unchecked
          WHERE unchecked.attempt_id = ${id}
            AND unchecked.status = 'pending' AND unchecked.unchecked_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM counted_observations AS standing
          WHERE standing.attempt_id = ${id} AND standing.outcome = 'positive'
            AND NOT ${UNCHECKED_OBSERVATION_SQL("standing.id")})))`;
