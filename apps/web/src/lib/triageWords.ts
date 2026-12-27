/**
 * A positive's triage in bit's words (findings loop F4; round obev): the one wording the
 * intent page's triage records and the Observations page share, so the two cannot drift.
 */
import { TRIAGE_CAUSE_LABELS, type TriageCause } from "@bit/contracts";

/** Where one claim's triage stands, as either page holds it. */
export interface TriageWordsInput {
  /** `running` is a claim's own status; `checking` is the Observations row's. */
  readonly status: "valid" | "dismissed" | "running" | "checking" | "pending";
  readonly decidedBy: string | null;
  readonly cause: TriageCause | null;
  /** Left unchecked in YOLO mode (round yolo1), as a claim, an observation or a row says it. */
  readonly uncheckedAt?: number | null | undefined;
  readonly unchecked?: boolean | undefined;
}

/** Whether nobody checked it and it holds nothing back: a check that runs on it is not that. */
export const leftUnchecked = (
  claim: Pick<TriageWordsInput, "status" | "uncheckedAt" | "unchecked">,
): boolean =>
  claim.status === "pending" &&
  (claim.unchecked === true || (claim.uncheckedAt ?? null) !== null);

/** What "Unchecked" means, on an attempt's row and over its transcript. */
export const LEFT_UNCHECKED_TITLE =
  "bit tried twice and could not check it. It holds nothing back, and no finding rests on it until you check it on the intent";

/** "valid", "marked valid by you", "dismissed by you", "being checked", "pending · timed out",
    "unchecked · timed out". */
export const triageWord = (claim: TriageWordsInput): string =>
  claim.status === "valid"
    ? claim.decidedBy === "operator"
      ? "marked valid by you"
      : "valid"
    : claim.status === "dismissed"
      ? claim.decidedBy === "operator"
        ? "dismissed by you"
        : claim.decidedBy === null
          ? "sent twice, kept once"
          : "dismissed"
      : claim.status === "running" || claim.status === "checking"
        ? "being checked"
        : `${leftUnchecked(claim) ? "unchecked" : "pending"}${claim.cause === null ? "" : ` · ${TRIAGE_CAUSE_LABELS[claim.cause].toLowerCase()}`}`;
