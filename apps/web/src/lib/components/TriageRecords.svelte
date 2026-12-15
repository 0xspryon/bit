<script lang="ts">
  /**
   * An attempt's triage records (findings loop F4, A9b K7): every positive it recorded and
   * what the triager made of it, in order, numbered — each with its time, the verdict and the
   * triager's reason in full. A dismissed positive is listed here and nowhere else: it never
   * counted, so it is not among the observations. The operator can watch a worker being
   * corrected without opening the transcript.
   */
  import {
    MAX_TRIAGE_DISMISSALS,
    TRIAGE_CAUSE_LABELS,
    triageClaimKey,
    type TriageView,
  } from "@bit/contracts";

  import { IconAngleRight } from "../icons";
  import When from "./When.svelte";

  let {
    claims,
    now,
    worker,
  }: {
    claims: readonly TriageView[];
    now: number;
    /** "Worker 2", for the standing line and what it sent after a dismissal. */
    worker: string;
  } = $props();

  const word = (claim: TriageView): string =>
    claim.status === "valid"
      ? claim.decidedBy === "operator"
        ? "marked valid by you"
        : "valid"
      : claim.status === "dismissed"
        ? claim.decidedBy === "operator"
          ? "dismissed by you"
          : "dismissed"
        : claim.status === "running"
          ? "being checked"
          : `pending${claim.cause === null ? "" : ` · ${TRIAGE_CAUSE_LABELS[claim.cause].toLowerCase()}`}`;

  let dismissed = $derived(
    claims.filter((claim) => claim.status === "dismissed").length,
  );
  let last = $derived(claims.at(-1));
  /**
   * "Triage · 3 checks · 2 dismissed, then valid". When the newest check is itself a
   * dismissal there is no "then": a valid observation followed by a dismissed result read
   * "1 dismissed, then dismissed" (F5 fix round 1, found live).
   */
  let summary = $derived(
    `Triage · ${String(claims.length)} ${claims.length === 1 ? "check" : "checks"}${
      dismissed === 0 ? "" : ` · ${String(dismissed)} dismissed`
    }${
      last === undefined || last.status === "dismissed"
        ? ""
        : `${dismissed === 0 ? " · " : ", then "}${word(last)}`
    }`,
  );
  /**
   * The newest record is your own dismissal (F5 review 2, N6). The rule below is about
   * the triager's dismissals — up to three, each one the worker may answer with better
   * evidence — and it read as if yours were one of them. Yours is final, and counts as
   * none of the worker's.
   */
  let dismissedByYou = $derived(
    last?.status === "dismissed" && last.decidedBy === "operator",
  );
  /**
   * Which dismissal it was, and of what (Follow-ups L, fui R1-p1; Follow-ups M, ful
   * R1-L1): an attempt's positives on any of the same requests are counted together
   * however each claim is worded, its result apart.
   */
  const dismissalOf = (claim: TriageView, dismissal: number): string =>
    `${String(dismissal)} of ${String(MAX_TRIAGE_DISMISSALS)} ${
      claim.subject === "result"
        ? "for the result"
        : "in this attempt on these requests"
    }`;
  /**
   * What the worker sent after a dismissal it could answer: only what bit can tell. It
   * once said "fixed its evidence and resubmitted" under a claim the worker had dropped
   * (fui R1-p1); bit compares the wording and the cited requests, never what they show.
   */
  const sentNext = (
    claim: TriageView,
    next: TriageView | undefined,
  ): string | null => {
    if (
      next === undefined ||
      claim.status !== "dismissed" ||
      claim.decidedBy === "operator" ||
      claim.dismissal === null ||
      claim.dismissal >= MAX_TRIAGE_DISMISSALS
    )
      return null;
    if ((next.subject ?? "observation") !== (claim.subject ?? "observation"))
      return null;
    if (triageClaimKey(next.testedClaim) !== triageClaimKey(claim.testedClaim))
      return `${worker} then sent a claim worded differently.`;
    const ids = (each: TriageView): string =>
      [...new Set(each.requests.map((request) => request.caidoId))]
        .sort()
        .join(" ");
    return `${worker} sent this claim again, ${
      ids(next) === ids(claim)
        ? "citing the same requests"
        : "citing other requests"
    }.`;
  };
  /** The model the triager ran on, from the claim's newest run. */
  const ranOn = (claim: TriageView): string => {
    const run = claim.runs.at(-1);
    return run?.model === null || run?.model === undefined
      ? ""
      : ` · ${run.model}`;
  };
</script>

<details
  class="triage"
  data-triage-records
  open={dismissed > 0 || last?.status === "pending"}
>
  <summary><IconAngleRight width="10" height="10" /> {summary}</summary>
  <ol class="records">
    {#each claims as claim, index (claim.triageId)}
      {@const next = sentNext(claim, claims[index + 1])}
      <li
        class={["record", claim.status]}
        data-status={claim.status}
        data-triage={claim.triageId}
      >
        <p class="line">
          <span class="n">{index + 1}</span>
          <span class="verdict">Triage · {word(claim)}</span>
          {#if claim.dismissal !== null}
            <span class="of">{dismissalOf(claim, claim.dismissal)}</span>
          {/if}
          <span class="at"
            ><When at={claim.updatedAt} {now} />{ranOn(claim)}</span
          >
        </p>
        <p class="claim">{claim.testedClaim}</p>
        {#if claim.reason !== null}
          <p class="reason">
            {claim.decidedBy === "operator" ? "You" : "Triager"}: {claim.reason}
          </p>
        {/if}
        <p class="cited">
          Cited:
          {#each claim.requests as request, at (request.caidoId + request.kind)}{at ===
            0
              ? ""
              : ", "}<span class="mono">{request.caidoId}</span>
            ({request.kind}){/each}
        </p>
        {#if next !== null}
          <p class="next">{next}</p>
        {/if}
      </li>
    {/each}
  </ol>
  {#if dismissedByYou}
    <p class="rule" data-rule="yours">
      You dismissed it, so it does not count. That is your decision, not one of
      the triager's {MAX_TRIAGE_DISMISSALS} dismissals: the worker is not asked to
      fix its evidence.
    </p>
  {:else}
    <p class="rule" data-rule="triager">
      A worker may have up to {MAX_TRIAGE_DISMISSALS} positives dismissed in one attempt
      on any of the same cited requests, however each claim is worded; a claim on
      requests of its own, such as a separate control, has its own count. After a
      third dismissal the worker records the claim as Inconclusive · triage dismissed
      and carries on.
    </p>
  {/if}
</details>

<style>
  .triage {
    max-width: none;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
  }
  summary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary :global(svg) {
    color: var(--icon-muted);
    transition: transform 120ms ease;
  }
  .triage[open] summary :global(svg) {
    transform: rotate(90deg);
  }
  .records {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    margin: 0;
    font: 400 12.5px/18px var(--font-sans);
  }
  .n {
    color: var(--text-muted);
    font-family: var(--font-mono);
  }
  .verdict {
    color: var(--text-base);
    font-weight: 500;
  }
  .record.pending .verdict {
    color: var(--state-fg-warning);
  }
  .of,
  .at {
    color: var(--text-muted);
    font: 400 11.5px/16px var(--font-mono);
  }
  .claim,
  .reason,
  .cited,
  .next,
  .rule {
    margin: 2px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .reason {
    color: var(--text-base);
    white-space: pre-wrap;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .rule {
    margin-top: 8px;
  }
</style>
