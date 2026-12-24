<script lang="ts">
  /**
   * One finding (A14): `/t/<id>/findings/<F-n>`, an old revision read-only as
   * `?revision=<n>`.
   *
   * - **Header**, which stays while the page scrolls: the way back and the id, the claim at
   *   the revision shown, the goal and the intent it came from on one line, the report's
   *   state and when it was confirmed. Withdraw… (a reason is required) on a live finding at
   *   its current revision; there is no un-withdraw, and nothing else here is editable. On an
   *   old revision, Back to current, and a band that says which one this is.
   * - What the operator should see before anything else is a panel at the top: the reviewer's
   *   notes when the report was flagged for them (P2), the withdrawal and its reason (P5).
   * - **Claim** and **Markers** — declared up front, with the confirming worker's results and
   *   the requests that show them; **Report draft** and **Proofs** (`FindingReport`,
   *   `FindingProofs`); **Where it came from** (`FindingOrigin`); **History**
   *   (`FindingHistory`).
   * - An observation F5 marks **contested** says so where it is listed, and so does each
   *   request its dismissed result check was over (F6a review 1, L3): the finding may rest on
   *   it, but not unflagged.
   *
   * Every claim, note and report here is text an agent wrote, shown as text: code only where
   * it is marked as code, a link only for a cited request that has a proof. A cited request
   * lights its proof's row and a click opens it, from wherever on the page it is cited.
   */
  import { onDay } from "../dates";
  import {
    MAX_REPORT_RETURNS,
    WITHDRAW_REASON_MAX_CHARS,
    type FindingMarkerView,
  } from "@bit/contracts";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import FindingHistory from "../components/FindingHistory.svelte";
  import FindingOrigin from "../components/FindingOrigin.svelte";
  import FindingProofs from "../components/FindingProofs.svelte";
  import FindingReport from "../components/FindingReport.svelte";
  import FindingCitation from "../components/FindingCitation.svelte";
  import FindingSection from "../components/FindingSection.svelte";
  import FindingText from "../components/FindingText.svelte";
  import Modal from "../components/Modal.svelte";
  import PlaceLink from "../components/PlaceLink.svelte";
  import When from "../components/When.svelte";
  import {
    IconArchive,
    IconArrowLeft,
    IconCheck,
    IconEye,
    IconHistory,
    IconWarning,
  } from "../icons";
  import {
    MARKER_LABELS,
    fieldWrittenIn,
    markerHeld,
    markerResultLine,
    pageReport,
    revisionAuthor,
    textPieces,
    withoutMarks,
    type RevisionField,
  } from "../findingsText";
  import type { Place } from "../place";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const findings = $derived(app.findings);
  const page = $derived(
    findings.page?.finding.findingId === findings.openId
      ? findings.page
      : undefined,
  );
  const finding = $derived(page?.finding);
  const shown = $derived(page?.shown);
  const old = $derived(
    finding !== undefined &&
      shown !== undefined &&
      shown.revision !== finding.revision,
  );
  const withdrawn = $derived(finding?.withdrawnAt != null);
  /** The report waits for the operator: its notes are open at the top, not folded (P2). */
  const flagged = $derived(
    page?.report?.needsOperator === true && !withdrawn && !old,
  );
  /** The proof files by the request they show: what a cited request links to. */
  const proofs = $derived(
    new Map(
      (page?.proofs?.files ?? []).flatMap((file) =>
        file.requestId === null ? [] : [[file.requestId, file] as const],
      ),
    ),
  );
  const confirming = $derived(
    finding?.sourceAttemptId == null
      ? undefined
      : page?.attempts.find(
          (attempt) => attempt.attemptId === finding.sourceAttemptId,
        ),
  );
  const title = $derived(shown === undefined ? "" : withoutMarks(shown.claim));

  const listPlace = $derived<Place>({
    kind: "section",
    targetId: app.viewTargetId,
    section: "findings",
  });
  const currentPlace = $derived<Place>({
    kind: "finding",
    targetId: app.viewTargetId,
    findingId: findings.openId,
  });

  /** The requests that show a marker's result, less the ones its own line already names. */
  const alsoCited = (marker: FindingMarkerView): readonly string[] => {
    const said = new Set(
      textPieces(marker.note ?? "", marker.requestIds).map(
        (piece) => piece.requestId,
      ),
    );
    return marker.requestIds.filter((id) => !said.has(id));
  };

  /* ── Withdraw ──────────────────────────────────────────────────────────── */
  let withdrawing = $state(false);
  let reason = $state("");
  const openWithdraw = () => {
    findings.withdrawDetail = "";
    reason = "";
    withdrawing = true;
  };
  const withdraw = async () => {
    if (await findings.withdraw(reason.trim())) withdrawing = false;
  };
</script>

{#snippet field(label: string, name: RevisionField, text: string | null)}
  <div class={["field", name]} data-part={`field-${name}`}>
    <h3>{label}</h3>
    {#if text === null}
      <p class="none">Not written yet.</p>
    {:else}
      <p class="prose"><FindingText {findings} {text} {proofs} /></p>
    {/if}
    {#if page !== undefined && shown !== undefined}
      {@const written = fieldWrittenIn(page.history, shown.revision, name)}
      {#if written !== undefined}
        <p class="written" data-part="written-in">
          <span title={revisionAuthor(written.by)}
            >{written.by.author === "bit" ? "bit" : "Planner"} · revision {written
              .by.revision}</span
          >
          {#if !old && page.report !== null && page.report.sourceRevision < written.by.revision}
            <span class="chip"
              ><IconHistory
                width="11"
                height="11"
                aria-hidden="true"
              />{written.added ? "Added" : "Changed"} in revision {written.by
                .revision} · not in the report</span
            >
          {/if}
        </p>
      {/if}
    {/if}
  </div>
{/snippet}

<div class="page">
  <header>
    <div class="top">
      <div class="titles">
        <div class="id-line">
          <PlaceLink
            {app}
            cls="back"
            label="Back to Findings"
            place={listPlace}
            onfollow={() => app.closeFinding()}
            ><IconArrowLeft width="15" height="15" /></PlaceLink
          >
          <span class="id">{findings.openId}</span>
          {#if withdrawn}
            <span class="chip" data-part="withdrawn-chip"
              ><IconArchive
                width="11"
                height="11"
                aria-hidden="true"
              />Withdrawn</span
            >
          {/if}
        </div>
        {#if page !== undefined && finding !== undefined && shown !== undefined}
          <!-- Two lines at most, for it stays in view: the Claim block holds it whole. -->
          <h1 class={{ dim: withdrawn }} data-part="claim-title" {title}>
            {title}
          </h1>
          <p class="from">
            <span class="goal" title={finding.sourceGoal.title}
              ><PlaceLink
                {app}
                place={{
                  kind: "goal",
                  targetId: app.viewTargetId,
                  goalId: finding.sourceGoal.goalId,
                  tab: "overview",
                }}>{finding.sourceGoal.title}</PlaceLink
              ></span
            >{#if finding.sourceGoal.ended}<span class="fixed faint"
                >(ended)</span
              >{/if}
            <span class="fixed" aria-hidden="true">›</span>
            <span class="intent" title={page.intent.question}
              ><PlaceLink
                {app}
                place={{
                  kind: "goal",
                  targetId: app.viewTargetId,
                  goalId: page.intent.goalId,
                  tab: "intents",
                  intent: page.intent.intentId,
                }}>{page.intent.question}</PlaceLink
              ></span
            >
            <span class="fixed" aria-hidden="true">·</span>
            {#if old}
              <span class="fixed rev"
                >Revision {shown.revision} of {finding.revision}
                <span class="faint">· read-only</span></span
              >
            {:else}
              <a class="fixed rev" href="#finding-history"
                >Revision {finding.revision} · history</a
              >
            {/if}
          </p>
        {/if}
      </div>
      {#if page !== undefined && old}
        <div class="actions">
          <PlaceLink {app} cls="act" place={currentPlace}
            ><IconArrowLeft width="13" height="13" aria-hidden="true" />Back to
            current</PlaceLink
          >
        </div>
      {:else if page !== undefined && !withdrawn}
        <div class="actions">
          <button type="button" class="act" onclick={openWithdraw}
            ><IconArchive
              width="13"
              height="13"
              aria-hidden="true"
            />Withdraw…</button
          >
        </div>
      {/if}
    </div>
    {#if page !== undefined && finding !== undefined && shown !== undefined}
      {@const cell = pageReport(
        finding,
        shown.revision,
        page.report?.acceptedBy,
      )}
      <dl>
        <div>
          <dt>Report</dt>
          <dd class={cell.tone} data-part="report-state">
            <span class="state"
              >{#if cell.tone === "attention"}<IconWarning
                  width="12"
                  height="12"
                  aria-hidden="true"
                />{:else if cell.tone === "behind"}<IconHistory
                  width="12"
                  height="12"
                  aria-hidden="true"
                />{/if}<span
                ><span class="state-label">{cell.label}</span>{cell.tail}</span
              ></span
            >
            {#if cell.sub !== ""}<span class="state-sub">{cell.sub}</span>{/if}
          </dd>
        </div>
        <div>
          <dt>Confirmed</dt>
          <dd data-part="confirmed">
            <When at={finding.createdAt} />{#if confirming !== undefined}, from <PlaceLink
                {app}
                place={{
                  kind: "attempt",
                  targetId: app.viewTargetId,
                  attemptId: confirming.attemptId,
                  goalId: page.intent.goalId,
                  intentId: page.intent.intentId,
                }}>Attempt {confirming.number}</PlaceLink
              >{/if}
          </dd>
        </div>
      </dl>
    {/if}
  </header>

  {#if page !== undefined && finding !== undefined && shown !== undefined && old}
    <div class="band" data-part="old-revision" role="status">
      <IconEye width="14" height="14" aria-hidden="true" />
      <span
        ><strong>Viewing revision {shown.revision} (read-only)</strong> · <PlaceLink
          {app}
          place={currentPlace}>Back to current</PlaceLink
        ></span
      >
      <span class="band-more"
        ><When at={shown.createdAt} /> · {revisionAuthor(shown)} · the finding is
        now at revision {finding.revision}</span
      >
    </div>
  {/if}

  <div class="scroll">
    <div class="body">
      {#if page === undefined || finding === undefined || shown === undefined}
        {#if findings.pageState === "missing"}
          <section class="gone" data-part="missing">
            <h2>No such finding</h2>
            <p>{findings.pageDetail}</p>
            <Button size="sm" onclick={() => app.closeFinding()}
              >Back to Findings</Button
            >
          </section>
        {:else if findings.pageState === "failed"}
          <div class="gone" data-part="failed">
            <p role="status">{findings.pageDetail}</p>
            <Button size="sm" onclick={() => void findings.reload()}
              >Try again</Button
            >
          </div>
        {:else}
          <p class="none" role="status">Reading this finding…</p>
        {/if}
      {:else}
        {#if withdrawn}
          <section class="panel" data-part="withdrawn" aria-label="Withdrawn">
            <p class="panel-title">
              <IconArchive width="14" height="14" aria-hidden="true" />
              <span
                >Withdrawn by you {onDay(finding.withdrawnAt ?? 0)}<When
                  at={finding.withdrawnAt ?? 0}
                /></span
              >
            </p>
            <p class="quote">“{finding.withdrawReason}”</p>
            <p class="panel-more">
              Agents keep seeing this finding as withdrawn, with your reason, so
              they do not raise it again. There is no un-withdraw in this
              version.
            </p>
          </section>
        {/if}
        {#if flagged && page.report !== null}
          <section
            class="panel flagged"
            data-part="flagged"
            aria-label="Needs your attention"
          >
            <p class="panel-title">
              <IconWarning width="15" height="15" aria-hidden="true" />
              <span>The reviewer flagged this report: needs your attention</span
              >
              {#if page.report.acceptedBy === "reviewer"}
                <span class="panel-aside"
                  >returned to its worker {MAX_REPORT_RETURNS} times without agreement</span
                >
              {/if}
            </p>
            <h3>Reviewer's notes</h3>
            {#if page.report.reviewNotes === null}
              <p class="notes none">The reviewer left no notes.</p>
            {:else}
              <p class="notes" data-part="review-notes">
                <FindingText
                  {findings}
                  text={page.report.reviewNotes}
                  {proofs}
                />
              </p>
            {/if}
          </section>
        {/if}

        <div class="grid wide-gap">
          <FindingSection
            title="Claim"
            count={`at revision ${String(shown.revision)}`}
            gap={14}
          >
            {@render field("Claim", "claim", shown.claim)}
            {@render field("Impact", "impact", shown.impact)}
            {@render field("Limitations", "limitations", shown.limitations)}
          </FindingSection>

          <FindingSection
            title="Markers"
            count={String(page.markers.length)}
            gap={0}
          >
            {#if page.markers.length === 0}
              <p class="none">This intent declared no markers.</p>
            {:else}
              <p class="declared-note">
                declared before testing{confirming === undefined
                  ? ""
                  : ` · results from Attempt ${String(confirming.number)}`}
              </p>
              <ul class="markers">
                {#each page.markers as marker, index (index)}
                  <li class="marker" data-held={markerHeld(marker)}>
                    <span class="kind">{MARKER_LABELS[marker.kind]}</span>
                    <div>
                      <p class="declared">
                        Declared: <FindingText
                          {findings}
                          text={marker.text}
                          {proofs}
                          ids={[]}
                        />
                      </p>
                      <p class={["result", marker.result === null && "none"]}>
                        <span class="tick" aria-hidden="true"
                          >{#if markerHeld(marker)}<IconCheck
                              width="13"
                              height="13"
                            />{/if}</span
                        >
                        <span
                          ><FindingText
                            {findings}
                            text={markerResultLine(marker.result, marker.note)}
                            {proofs}
                            ids={marker.requestIds}
                          />{#each alsoCited(marker) as id (id)}
                            {@const file = proofs.get(id)}
                            {" "}<span class="cited"
                              >{#if file === undefined}{id}{:else}<FindingCitation
                                  {findings}
                                  {file}
                                  text={id}
                                />{/if}</span
                            >{/each}</span
                        >
                      </p>
                    </div>
                  </li>
                {/each}
              </ul>
            {/if}
          </FindingSection>
        </div>

        <!-- An old revision is read for what it says: the report gets the page's width. -->
        <div class={["grid", old ? "one" : "report-first"]}>
          {#key finding.findingId}
            <FindingReport {findings} {page} {proofs} notesAbove={flagged} />
          {/key}
          <FindingProofs {findings} proofs={page.proofs} />
        </div>

        {#key finding.findingId}
          <FindingOrigin {app} {page} {proofs} />
          <FindingHistory {app} {page} />
        {/key}
      {/if}
    </div>
  </div>
</div>

{#if withdrawing && finding !== undefined}
  <Modal
    title="Withdraw {finding.findingId}?"
    width={520}
    closeButton={false}
    plain
    onclose={() => (withdrawing = false)}
  >
    {#snippet body()}
      <p class="copy">
        Agents keep seeing this finding as withdrawn, with your reason, so they
        do not raise it again.
      </p>
      <div class="reason">
        <div class="reason-head">
          <label for="finding-withdraw-reason">Reason</label>
          <span class="required">Required</span>
        </div>
        <!-- svelte-ignore a11y_autofocus -->
        <textarea
          id="finding-withdraw-reason"
          rows="3"
          autofocus
          required
          maxlength={WITHDRAW_REASON_MAX_CHARS}
          placeholder="Why it is not a finding to report: a known issue, out of scope, a duplicate…"
          bind:value={reason}
          disabled={findings.busy}></textarea>
      </div>
      {#if findings.withdrawDetail !== ""}
        <Banner tone="danger">{findings.withdrawDetail}</Banner>
      {/if}
      <p class="undo">There is no un-withdraw in this version.</p>
    {/snippet}
    {#snippet footer()}
      <Button
        variant="neutral"
        size="page"
        onclick={() => (withdrawing = false)}>Cancel</Button
      >
      <!-- A normal primary action, not a red one: nothing is deleted (A14 P9). -->
      <Button
        variant="primary"
        size="page"
        loading={findings.busy}
        disabled={reason.trim() === ""}
        onclick={() => void withdraw()}
      >
        <IconArchive width="13" height="13" /> Withdraw
      </Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .page {
    --side: 32px;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    container-type: inline-size;
  }
  /* ── The header, which stays ─────────────────────────────────────────── */
  header {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 12px;
    padding: 16px var(--side) 14px;
    border-bottom: 1px solid var(--border-base);
    overflow-wrap: anywhere;
  }
  .top {
    display: flex;
    align-items: flex-start;
    gap: 12px 24px;
  }
  .titles {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .id-line {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 28px;
  }
  .id-line :global(.back) {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: var(--radius-md);
    color: var(--icon-base);
  }
  .id-line :global(.back:hover) {
    background: var(--overlay-hover);
  }
  .id {
    color: var(--text-muted);
    font: 500 13px/20px var(--font-mono);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    height: 22px;
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 11px;
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .chip :global(svg) {
    color: var(--icon-muted);
  }
  h1 {
    display: -webkit-box;
    margin: 0 0 0 38px;
    overflow: hidden;
    color: var(--text-base);
    font: 530 20px/28px var(--font-sans);
    letter-spacing: -0.005em;
    text-wrap: pretty;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  h1.dim {
    color: var(--text-muted);
  }
  .from {
    display: flex;
    gap: 6px;
    margin: 0 0 0 38px;
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
    white-space: nowrap;
  }
  /* Both give way, the intent first: the goal's name says which work this was. */
  .goal,
  .intent {
    overflow: hidden;
    color: var(--text-muted);
    text-overflow: ellipsis;
  }
  .goal {
    flex: 0 1 auto;
    min-width: 72px;
    max-width: 40%;
  }
  .intent {
    flex: 0 4 auto;
    min-width: 120px;
    max-width: 560px;
    font-family: var(--font-mono);
  }
  .from :global(a) {
    text-decoration-color: transparent;
  }
  .from :global(a:hover) {
    text-decoration-color: currentColor;
  }
  .fixed {
    flex: none;
  }
  .rev {
    color: var(--text-base);
  }
  .from a.rev {
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  .faint {
    color: var(--text-faint);
  }
  .actions {
    flex: none;
  }
  .actions :global(.act) {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    box-sizing: border-box;
    height: 30px;
    padding: 0 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: none;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    text-decoration: none;
    white-space: nowrap;
    cursor: pointer;
  }
  .actions :global(.act:hover) {
    background: var(--overlay-hover);
  }
  .actions :global(.act:focus-visible) {
    outline: 1px solid var(--border-focus);
    outline-offset: 2px;
  }
  dl {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 32px;
    margin: 0 0 0 38px;
  }
  dl > div {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  dt,
  h3 {
    margin: 0;
    color: var(--text-faint);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  dd {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .state {
    display: flex;
    gap: 6px;
  }
  .state :global(svg) {
    flex: none;
    margin-top: 2px;
  }
  dd.behind .state-label {
    color: var(--text-base);
  }
  dd.attention .state {
    color: var(--state-fg-warning);
    font-weight: 530;
  }
  .state-sub {
    display: block;
    max-width: 440px;
    margin-top: 3px;
    font: 400 11px/16px var(--font-sans);
  }
  /* ── The old revision's band ─────────────────────────────────────────── */
  .band {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 12px;
    padding: 9px var(--side);
    border-bottom: 1px solid var(--border-base);
    background: var(--bg-layer-02);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .band :global(svg) {
    flex: none;
    color: var(--icon-base);
  }
  .band strong {
    font-weight: 530;
  }
  .band-more {
    color: var(--text-muted);
    font-size: 12px;
  }
  /* ── The page under it ───────────────────────────────────────────────── */
  .scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 36px;
    box-sizing: content-box;
    max-width: 1144px;
    padding: 24px var(--side) 40px;
    /* Agent text can hold one long unbroken token (a URL, an id, a payload): it wraps
       inside its column rather than run over the next one (F6a review 1, L4). */
    overflow-wrap: anywhere;
  }
  .grid {
    display: grid;
    gap: 36px 32px;
    align-items: start;
  }
  .grid.one {
    grid-template-columns: minmax(0, 1fr);
  }
  .grid.wide-gap {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: 40px;
  }
  .grid.report-first {
    grid-template-columns: minmax(0, 1.08fr) minmax(0, 1fr);
  }
  @container (max-width: 860px) {
    header,
    .band,
    .body {
      --side: 24px;
    }
    /* The button keeps the id's line, so that the title has the whole width under it. */
    .top {
      position: relative;
    }
    .actions {
      position: absolute;
      top: 0;
      right: 0;
    }
    .intent {
      max-width: 340px;
    }
    .grid.wide-gap,
    .grid.report-first {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .none {
    margin: 0;
    color: var(--text-faint);
    font: 400 13px/20px var(--font-sans);
  }
  dd.none {
    font: 400 12px/16px var(--font-sans);
  }
  .gone {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .gone h2 {
    margin: 0;
    color: var(--text-base);
    font: 530 14px/20px var(--font-sans);
  }
  .gone p {
    margin: 0;
  }
  /* ── What is said before anything else ───────────────────────────────── */
  .panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .panel p {
    margin: 0;
  }
  .panel .panel-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 10px;
    color: var(--text-base);
    font: 530 14px/20px var(--font-sans);
  }
  .panel-title :global(svg) {
    flex: none;
  }
  .panel-aside {
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
  .quote {
    color: var(--text-base);
    font: 400 14px/22px var(--font-sans);
    white-space: pre-wrap;
  }
  .panel-more {
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .panel.flagged {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
  }
  .panel.flagged .panel-title {
    color: var(--state-fg-warning);
  }
  .panel.flagged .panel-aside,
  .panel.flagged h3,
  .panel.flagged .none {
    color: var(--text-muted);
  }
  .notes {
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    white-space: pre-wrap;
  }
  /* ── Claim ───────────────────────────────────────────────────────────── */
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .prose {
    margin: 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
    white-space: pre-line;
  }
  .claim .prose {
    font: 400 14px/22px var(--font-sans);
  }
  .written {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    margin: 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  /* ── Markers ─────────────────────────────────────────────────────────── */
  .declared-note {
    margin: -2px 0 4px;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .markers {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .marker {
    display: grid;
    grid-template-columns: 112px minmax(0, 1fr);
    gap: 4px 14px;
    padding: 12px 0;
    border-top: 1px solid var(--border-muted);
  }
  .marker:first-child {
    border-top: 0;
  }
  .kind {
    padding-top: 2px;
    color: var(--text-faint);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .marker > div {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .declared {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .result {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    margin: 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
  }
  .result.none {
    color: var(--text-faint);
  }
  .tick {
    display: flex;
    flex: none;
    justify-content: center;
    width: 13px;
    padding-top: 3px;
    color: var(--icon-base);
  }
  .cited {
    color: var(--text-muted);
    font: 400 12px/20px var(--font-mono);
    white-space: nowrap;
  }
  /* ── The withdraw dialog (P9) ────────────────────────────────────────── */
  .copy,
  .undo {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .undo {
    color: var(--text-faint);
    font-size: 12px;
    line-height: 18px;
  }
  .reason {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .reason-head {
    display: flex;
    justify-content: space-between;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .required {
    color: var(--text-faint);
    font-weight: 400;
  }
  textarea {
    box-sizing: border-box;
    width: 100%;
    min-height: 84px;
    padding: 10px 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    resize: vertical;
  }
  textarea:focus-visible {
    border-color: var(--border-focus);
    outline: none;
  }
</style>
