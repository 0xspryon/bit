<script lang="ts">
  /**
   * The triage-pending card (findings loop F4, A9b K6): a positive the triager could not
   * check, which holds its intent open until the operator decides.
   *
   * Its first line is the cause and says nothing waits on the worker; then the positive and
   * the requests it cites; then the three ways forward. **Re-triage** runs the triager again
   * on the stored claim. **Mark valid** confirms it without the triager. **Dismiss…** needs
   * a reason — its button stays disabled until there is one — and says what follows. bit does
   * not retry on its own, so the card stays until one of the three is chosen.
   *
   * On the observation's own page (A19) the claim, its result and its requests are already
   * there: `lean` leaves them out, and its id from the first line; nothing else changes. On
   * the intent's own page (A20, `page`) thirty requests stand beside the claim, not under it.
   */
  import {
    TRIAGE_CAUSE_LABELS,
    triagePendingSentence,
    type TriageView,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { observationLabel } from "../intentText";
  import { leftUnchecked } from "../triageWords";
  import Button from "./Button.svelte";
  import CitedRequests from "./CitedRequests.svelte";
  import CopyButton from "./CopyButton.svelte";

  let {
    app,
    triage,
    workerRunning,
    lean = false,
    page = false,
  }: {
    app: App;
    triage: TriageView;
    /** Whether the attempt that recorded it still runs: the card's first line says which. */
    workerRunning: boolean;
    /** Without the id, the claim, the result line and the cited requests. */
    lean?: boolean;
    /** On the intent's own page (A20): the claim beside its requests, in little room. */
    page?: boolean;
  } = $props();

  let dismissing = $state(false);
  let confirming = $state(false);
  let reason = $state("");
  let busy = $derived(app.triage.busy === triage.triageId);
  let refusal = $derived(app.triage.refusals[triage.triageId] ?? "");
  let checking = $derived(app.triage.checking(triage));
  /** A result is named as the result: the observation it rests on was checked (L1). */
  let isResult = $derived(triage.subject === "result");
  /** Left unchecked in YOLO mode (round yolo1): it holds nothing back, and can be checked. */
  let unchecked = $derived(!checking && leftUnchecked(triage));
  let holds = $derived(
    unchecked || triage.uncheckedAt !== undefined
      ? "holds nothing back"
      : "holds this intent open",
  );
  let label = $derived(
    isResult
      ? "the result this attempt ended with"
      : page && triage.observationId !== null
        ? observationLabel(triage.observationId)
        : (triage.observationId ?? triage.triageId),
  );
</script>

<section
  class={["triage-card", { page, unchecked }]}
  data-triage={triage.triageId}
  data-unchecked={unchecked ? "" : undefined}
  aria-label={unchecked ? "Left unchecked" : "Triage pending"}
>
  <p class="head">
    <strong>{unchecked ? "Left unchecked" : "Triage pending"}</strong>
    {#if lean}
      <span class="what">· {holds}</span>
    {:else if checking}
      <span class="what">· {label} being checked · {holds}</span>
    {:else}
      <span class="what">· {label} could not be checked · {holds}</span>
    {/if}
    {#if triage.cause !== null && !checking}
      <span class="cause">{TRIAGE_CAUSE_LABELS[triage.cause]}</span>
    {/if}
  </p>
  <div class="beside">
    <div class="said">
      <p class="why">
        {#if checking}
          The triager is checking this {isResult ? "result" : "positive"} now.{triage.uncheckedAt ===
          undefined
            ? " The intent stays open until it answers."
            : ""}
        {:else if unchecked}
          bit could not check it, and in YOLO mode it does not wait for you. No
          finding rests on this {isResult ? "result" : "positive"} and it cannot end
          the goal until you check it here.
        {:else}
          {triagePendingSentence(triage.cause, workerRunning)}
        {/if}
      </p>
      {#if triage.reason !== null && !checking}
        <p class="detail">{triage.reason}</p>
      {/if}
      {#if !lean}
        <p class="claim">{triage.testedClaim}</p>
        <p class="result">{triage.resultLine}</p>
        {#if !page}<ul class="cited" aria-label="Cited requests">
            {#each triage.requests as request (request.caidoId + request.kind)}
              <li>
                <span class="req mono">{request.caidoId}</span>
                <CopyButton text={request.caidoId} label="Copy request id" />
                <span class="kind">{request.kind}</span>
                {#if request.whyNotReplayed !== null}
                  <span class="not-replayed">{request.whyNotReplayed}</span>
                {/if}
                {#if request.identifies !== undefined}
                  <span
                    class="not-replayed"
                    data-identifies={request.identifies}
                    >identifies {request.identifies}</span
                  >
                {/if}
              </li>
            {/each}
          </ul>{/if}
      {/if}

      {#if triage.status !== "running"}
        {#if dismissing}
          <div class="decide">
            <label class="reason">
              <span>Why it is dismissed</span>
              <textarea
                rows="2"
                bind:value={reason}
                placeholder="What the cited requests show instead"></textarea>
            </label>
            <p class="follows">
              The intent reopens for the next worker, with your reason.
            </p>
            <div class="actions">
              <Button
                size="sm"
                variant="primary"
                disabled={reason.trim() === "" || busy}
                onclick={async () => {
                  if (await app.triage.dismiss(triage.triageId, reason.trim()))
                    dismissing = false;
                }}>Dismiss</Button
              >
              <Button
                size="sm"
                disabled={busy}
                onclick={() => {
                  dismissing = false;
                }}>Cancel</Button
              >
            </div>
          </div>
        {:else if confirming}
          <div class="decide">
            <p class="follows">You are confirming this without the triager.</p>
            <div class="actions">
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onclick={async () => {
                  if (await app.triage.markValid(triage.triageId))
                    confirming = false;
                }}>Mark valid</Button
              >
              <Button
                size="sm"
                disabled={busy}
                onclick={() => {
                  confirming = false;
                }}>Cancel</Button
              >
            </div>
          </div>
        {:else}
          <div class="actions">
            <Button
              size="sm"
              disabled={busy || checking}
              onclick={() => void app.triage.retriage(triage)}
              >{checking ? "Checking…" : "Re-triage"}</Button
            >
            <Button
              size="sm"
              disabled={busy}
              onclick={() => {
                confirming = true;
              }}>Mark valid</Button
            >
            <Button
              size="sm"
              disabled={busy}
              onclick={() => {
                dismissing = true;
              }}>Dismiss…</Button
            >
          </div>
        {/if}
      {/if}
      {#if refusal !== ""}
        <p class="refusal" role="alert">{refusal}</p>
      {/if}
    </div>
    {#if page && triage.requests.length > 0}
      <div class="requests"><CitedRequests requests={triage.requests} /></div>
    {/if}
  </div>
</section>

<style>
  .triage-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-width: 760px;
    padding: 12px 14px;
    border: 1px solid var(--state-border-warning);
    border-radius: 6px;
    background: var(--bg-base);
  }
  /* It waits for nobody (round yolo1). */
  .unchecked {
    border-color: var(--border-base);
  }
  .unchecked .head {
    color: var(--text-base);
  }
  .unchecked .cause {
    border-color: var(--border-base);
  }
  /* Only on the page are there columns; elsewhere the card is one. */
  .beside,
  .said {
    display: contents;
  }
  .page {
    max-width: none;
    container-type: inline-size;
  }
  .page .beside {
    display: grid;
    grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
    gap: 16px 20px;
  }
  .page .said {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .page .claim {
    font: 500 13px/20px var(--font-sans);
  }
  .page .result {
    font: 400 13px/20px var(--font-sans);
  }
  .requests {
    min-width: 0;
    padding-left: 20px;
    border-left: 1px solid var(--border-base);
  }
  @container (max-width: 639px) {
    .page .beside {
      grid-template-columns: minmax(0, 1fr);
    }
    .requests {
      padding: 12px 0 0;
      border: solid var(--border-base);
      border-width: 1px 0 0;
    }
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    margin: 0;
    color: var(--state-fg-warning);
    font: 400 12.5px/18px var(--font-sans);
  }
  .head strong {
    font-weight: 500;
  }
  .what {
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }
  .cause {
    padding: 0 7px;
    border: 1px solid var(--state-border-warning);
    border-radius: 9px;
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .why {
    margin: 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .detail,
  .result {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .claim {
    margin: 4px 0 0;
    color: var(--text-base);
    font: 400 12.5px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .cited {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    margin: 2px 0 0;
    padding: 0;
    list-style: none;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .cited li {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .req {
    color: var(--text-base);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .not-replayed {
    overflow-wrap: anywhere;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
  }
  .decide {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 4px;
  }
  .reason {
    display: flex;
    flex-direction: column;
    gap: 4px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .reason textarea {
    padding: 6px 8px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
    resize: vertical;
  }
  .follows {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .refusal {
    margin: 4px 0 0;
    color: var(--state-fg-danger);
    font: 400 12px/18px var(--font-sans);
  }
</style>
