<script lang="ts">
  /**
   * One finding (A14, findings loop F6a): `/t/<id>/findings/<F-n>`, an old revision read-only
   * as `?revision=<n>`.
   *
   * - **Header**: the claim at the revision shown, where it came from, the report's state and
   *   when it was confirmed. Withdraw… (a reason is required) on a live finding at its current
   *   revision; there is no un-withdraw, and nothing else here is editable.
   * - **Claim** (claim, impact, limitations) and **Markers** (declared up front, with the
   *   confirming worker's results).
   * - **Report**: the stored report, else "No report yet". One written from an older revision
   *   is behind the finding, never invalid.
   * - **Where it came from**: the source goal, the finding intent, its attempts, the
   *   observations the revision rests on (possibly another goal's, or an ended goal's), and
   *   the proxy requests they cite.
   * - **History** at the bottom: the withdrawal (its own line, not a revision), then every
   *   revision, newest first; an old one opens read-only; the one the report was written
   *   from says so.
   * - An observation F5 marks **contested** says so where it is listed, and so does each
   *   request its dismissed result check was over (F6a review 1, L3): the finding may rest
   *   on it, but not unflagged.
   *
   * - **Report** and **Proofs** side by side (findings loop F6b-2, A14 P1/P2/P7): who
   *   accepted the report — the reviewer, the reviewer after three returns flagged for you,
   *   or you without a review; each proof file the report cited, copied with the finding,
   *   with its size and the request it shows, opening as captured. A cited request id in
   *   the report highlights its proof row on hover and opens it on a click. A folder that
   *   was moved reads *proofs missing*, naming the path; its rows stay and do not open.
   *   The identity requests the report cites are listed under it, as its review session
   *   lists them (encv R1-n2).
   * - At 768 px every pair stacks in reading order (P10).
   *
   * Left out until they exist: Verify and verification (v2).
   */
  import {
    WITHDRAW_REASON_MAX_CHARS,
    citedIdentityWords,
    findingContestedRequestWords,
    findingContestedRequests,
    type FindingRevisionView,
  } from "@bit/contracts";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import Modal from "../components/Modal.svelte";
  import When from "../components/When.svelte";
  import {
    IconAngleLeft,
    IconArchive,
    IconCheck,
    IconHistory,
    IconWarning,
  } from "../icons";
  import {
    MARKER_LABELS,
    citedPieces,
    contestedLine,
    markerResultLine,
    proofSize,
    proofsStateNote,
    reportCell,
    revisionAuthor,
    revisionChanges,
  } from "../findingsText";
  import { acceptedByWords } from "../reportsText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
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
  const cell = $derived(
    finding === undefined
      ? undefined
      : reportCell(finding.report, finding.revision, withdrawn),
  );
  /** The shown revision's requests a contested observation's dismissed check was over. */
  const contestedRequests = $derived(
    shown === undefined || page === undefined
      ? new Map()
      : findingContestedRequests(shown.evidenceIds, page.observations),
  );
  /** The proof rows by the request they show: what a citation in the report points at. */
  const proofByRequest = $derived(
    new Map(
      (page?.proofs?.files ?? []).flatMap((file) =>
        file.requestId === null ? [] : [[file.requestId, file] as const],
      ),
    ),
  );
  /** The request a hovered citation names: its proof row is highlighted. */
  let highlighted = $state("");
  const confirming = $derived(
    finding?.sourceAttemptId == null
      ? undefined
      : page?.attempts.find(
          (attempt) => attempt.attemptId === finding.sourceAttemptId,
        ),
  );

  /* ── Links ─────────────────────────────────────────────────────────────── */
  const follow = (place: Place, event: MouseEvent) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  };
  const listPlace = (): Place => ({
    kind: "section",
    targetId: app.viewTargetId,
    section: "findings",
  });
  const revisionPlace = (revision: number | undefined): Place => ({
    kind: "finding",
    targetId: app.viewTargetId,
    findingId: findings.openId,
    ...(revision === undefined ? {} : { revision }),
  });
  const goalPlace = (goalId: string): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "overview",
  });
  const intentPlace = (
    goalId: string,
    intentId: string,
    observation?: string,
  ): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "intents",
    intent: intentId,
    ...(observation === undefined ? {} : { observation }),
  });
  const attemptPlace = (attemptId: string): Place => ({
    kind: "attempt",
    targetId: app.viewTargetId,
    attemptId,
    ...(page === undefined
      ? {}
      : { goalId: page.intent.goalId, intentId: page.intent.intentId }),
  });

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

  const before = (
    revision: FindingRevisionView,
  ): FindingRevisionView | undefined =>
    page?.history.find((each) => each.revision === revision.revision - 1);
</script>

{#snippet link(place: Place, text: string, cls = "")}
  <a class={cls} href={pathOf(place)} onclick={(event) => follow(place, event)}
    >{text}</a
  >
{/snippet}

<div class={["page", app.drawerHidden && "centered"]}>
  <div class="inner">
    <nav class="crumb">
      <a
        class="back"
        aria-label="Back to Findings"
        href={pathOf(listPlace())}
        onclick={(event) => {
          if (!routedInApp(event)) return;
          event.preventDefault();
          app.closeFinding();
        }}><IconAngleLeft width="13" height="13" /></a
      >
      <span class="mono">{findings.openId}</span>
    </nav>

    {#if page === undefined || finding === undefined || shown === undefined || cell === undefined}
      {#if findings.pageState === "missing"}
        <section class="card gone" data-part="missing">
          <h2>No such finding</h2>
          <p>{findings.pageDetail}</p>
          <Button size="sm" onclick={() => app.closeFinding()}
            >Back to Findings</Button
          >
        </section>
      {:else if findings.pageState === "failed"}
        <p class="quiet" role="status">{findings.pageDetail}</p>
        <Button onclick={() => void findings.reload()}>Try again</Button>
      {:else}
        <p class="quiet" role="status">Reading this finding…</p>
      {/if}
    {:else}
      <header class="head">
        <div class="titles">
          <!-- Clamped to three lines: the Claim block below holds it whole. -->
          <h1 data-part="claim-title" title={shown.claim}>{shown.claim}</h1>
          <p class="from">
            {@render link(
              goalPlace(finding.sourceGoal.goalId),
              finding.sourceGoal.title,
              "goal",
            )}{#if finding.sourceGoal.ended}<span class="ended"
                >{" (ended)"}</span
              >{/if}
            <span class="sep" aria-hidden="true">›</span>
            {@render link(
              intentPlace(page.intent.goalId, page.intent.intentId),
              page.intent.question,
              "intent mono",
            )}
            <span class="sep" aria-hidden="true">·</span>
            <a class="rev" href="#finding-history"
              >Revision {finding.revision} · history</a
            >
          </p>
          <dl class="meta">
            <div>
              <dt>Report</dt>
              <dd class={["report", cell.tone]} data-part="report-state">
                {#if cell.tone === "attention"}<IconWarning
                    width="12"
                    height="12"
                  />{:else if cell.tone === "behind"}<IconHistory
                    width="12"
                    height="12"
                  />{/if}
                {cell.label}{#if cell.sub !== ""}<span class="sub-l"
                    >{` · ${cell.sub}`}</span
                  >{/if}
              </dd>
            </div>
            <div>
              <dt>Confirmed</dt>
              <dd>
                <When at={finding.createdAt} />{#if confirming !== undefined},
                  from
                  {@render link(
                    attemptPlace(confirming.attemptId),
                    `Attempt ${String(confirming.number)}`,
                  )}{/if}
              </dd>
            </div>
          </dl>
        </div>
        {#if !withdrawn && !old}
          <div class="actions">
            <Button size="page" onclick={openWithdraw}>
              <IconArchive width="12" height="12" /> Withdraw…
            </Button>
          </div>
        {/if}
      </header>

      {#if withdrawn}
        <div class="banner-wrap" data-part="withdrawn">
          <Banner tone="warning"
            >Withdrawn by you <When at={finding.withdrawnAt ?? 0} />: {finding.withdrawReason}
            Agents are told it is withdrawn and not to pursue it again.</Banner
          >
        </div>
      {/if}
      {#if old}
        <div class="banner-wrap" data-part="old-revision">
          <Banner tone="info"
            >Viewing revision {shown.revision} of {finding.revision}, read-only
            ·
            {@render link(revisionPlace(undefined), "Back to current")}</Banner
          >
        </div>
      {/if}

      <div class="grid">
        <section class="block" aria-label="Claim">
          <h2 class="caps">
            Claim <span class="k">at revision {shown.revision}</span>
          </h2>
          <h3>Claim</h3>
          <p class="prose">{shown.claim}</p>
          <h3>Impact</h3>
          {#if shown.impact === null}<p class="none">
              Not written yet.
            </p>{:else}<p class="prose">
              {shown.impact}
            </p>{/if}
          <h3>Limitations</h3>
          {#if shown.limitations === null}<p class="none">
              Not written yet.
            </p>{:else}<p class="prose">{shown.limitations}</p>{/if}
        </section>

        <section class="block" aria-label="Markers">
          <h2 class="caps">
            Markers <span class="k">{page.markers.length}</span>
          </h2>
          {#if page.markers.length === 0}
            <p class="none">This intent declared no markers.</p>
          {:else}
            <p class="note">
              Declared before testing{confirming === undefined
                ? ""
                : ` · results from Attempt ${String(confirming.number)}`}
            </p>
            <ul class="markers">
              {#each page.markers as marker, index (index)}
                <li class="marker">
                  <span class="mk">{MARKER_LABELS[marker.kind]}</span>
                  <div>
                    <p class="declared">Declared: {marker.text}</p>
                    <p class={["result", marker.result === "observed" && "ok"]}>
                      {#if marker.result === "observed"}<IconCheck
                          width="11"
                          height="11"
                        />{/if}
                      {markerResultLine(marker.result, marker.note)}
                    </p>
                  </div>
                </li>
              {/each}
            </ul>
          {/if}
        </section>
      </div>

      <div class="grid">
        <section class="block" aria-label="Report" data-part="report">
          <h2 class="caps">Report</h2>
          {#if page.report === null}
            <p class="none">No report yet.</p>
          {:else}
            <p class="note">
              Written from revision {page.report.sourceRevision} ·
              <When
                at={page.report.createdAt}
              />{#if page.report.sourceRevision < finding.revision}{` · behind the finding, which is at revision ${String(finding.revision)}`}{/if}
            </p>
            {#if page.report.acceptedBy !== undefined}
              <!-- Who accepted it (F6b-2, A14 P2). -->
              <p
                class={[
                  "accepted-by",
                  page.report.acceptedBy === "operator" && "by-you",
                ]}
                data-part="accepted-by"
              >
                {acceptedByWords({
                  decidedBy: page.report.acceptedBy,
                  needsOperator: page.report.needsOperator,
                })}{#if page.report.reportId !== undefined}<span class="k"
                    >{` · report ${page.report.reportId}`}</span
                  >{/if}
              </p>
            {/if}
            {#if page.report.needsOperator && !withdrawn}
              <div class="banner-wrap">
                <Banner tone="warning"
                  >The reviewer flagged this report: it needs your attention.</Banner
                >
              </div>
            {/if}
            <pre
              class="report-text"
              data-part="report-text">{#each citedPieces( page.report.content, [...proofByRequest.keys()] ) as piece, index (index)}{#if piece.requestId === undefined}{piece.text}{:else}<button
                    type="button"
                    class={["cite", highlighted === piece.requestId && "lit"]}
                    data-cite={piece.requestId}
                    title="Open its proof"
                    onmouseenter={() => (highlighted = piece.requestId ?? "")}
                    onmouseleave={() => (highlighted = "")}
                    onfocus={() => (highlighted = piece.requestId ?? "")}
                    onblur={() => (highlighted = "")}
                    onclick={() => {
                      const file = proofByRequest.get(piece.requestId ?? "");
                      if (file !== undefined && file.present)
                        void findings.openProof(file.name);
                    }}>{piece.text}</button
                  >{/if}{/each}</pre>
            {#if page.report.identities !== undefined}
              <!-- The identity requests the report cites (Follow-ups M; encv R1-n2), in the
                   words its review session shows them. -->
              <p class="note" data-part="identities">
                Identity requests: {#each page.report.identities as mark, index (`${mark.caidoId} ${mark.actorId}`)}{index ===
                  0
                    ? ""
                    : " · "}<span class="mono">{mark.caidoId}</span>
                  <span data-identifies={mark.actorId}
                    >{citedIdentityWords(mark)}</span
                  >{/each}
              </p>
            {/if}
            {#if page.report.reviewNotes !== null}
              <p class="note">Reviewer's notes: {page.report.reviewNotes}</p>
            {/if}
          {/if}
        </section>

        <section class="block" aria-label="Proofs" data-part="proofs">
          <h2 class="caps">
            Proofs <span class="k">{page.proofs?.files.length ?? 0}</span>
          </h2>
          {#if page.proofs === undefined}
            <p class="none">
              No proofs: this finding was not confirmed by a report.
            </p>
          {:else}
            <p class="folder mono" data-part="proofs-folder">
              {page.proofs.folder}
            </p>
            {#if proofsStateNote(page.proofs) !== undefined}
              <p
                class={["proofs-note", page.proofs.state]}
                data-part="proofs-state"
                data-state={page.proofs.state}
              >
                {proofsStateNote(page.proofs)}
              </p>
            {/if}
            <ul class="proofs">
              {#each page.proofs.files as file (file.name)}
                {@const open = findings.proofOpen === file.name}
                <li
                  class={[
                    "proof",
                    !file.present && "absent",
                    file.requestId !== null &&
                      highlighted === file.requestId &&
                      "lit",
                  ]}
                  data-proof={file.name}
                  data-request={file.requestId ?? ""}
                >
                  <button
                    type="button"
                    class="proof-row"
                    disabled={!file.present}
                    aria-expanded={file.present ? open : undefined}
                    onclick={() => void findings.openProof(file.name)}
                  >
                    <span class="req mono">{file.requestId ?? "—"}</span>
                    <span class="pname mono">{file.name}</span>
                    {#if file.present && file.size !== null}
                      <span class="size">{proofSize(file.size)}</span>
                    {:else}
                      <span class="missing">Missing on disk</span>
                    {/if}
                  </button>
                  {#if open}
                    {#if findings.proof !== undefined && findings.proof.name === file.name}
                      <pre class="proof-text" data-part="proof-text">{findings
                          .proof.content}</pre>
                      {#if findings.proof.truncated}
                        <p class="note">
                          Cut at {proofSize(findings.proof.shownBytes)} of {proofSize(
                            findings.proof.size,
                          )}: the whole file is at {page.proofs
                            .folder}/{file.name}.
                        </p>
                      {/if}
                    {:else if findings.proofDetail !== ""}
                      <p class="note" role="alert">{findings.proofDetail}</p>
                    {:else}
                      <p class="note" role="status">Reading…</p>
                    {/if}
                  {/if}
                </li>
              {/each}
            </ul>
            <p class="note">
              Shown as captured: cookies and tokens included, as the
              engagement's test accounts sent them.
            </p>
          {/if}
        </section>
      </div>

      <section class="block wide" aria-label="Where it came from">
        <h2 class="caps">Where it came from</h2>
        <dl class="trace">
          <dt>Source goal</dt>
          <dd>
            {@render link(
              goalPlace(finding.sourceGoal.goalId),
              finding.sourceGoal.title,
            )}{finding.sourceGoal.ended ? " (ended)" : ""}
          </dd>
          <dt>Finding intent</dt>
          <dd>
            {@render link(
              intentPlace(page.intent.goalId, page.intent.intentId),
              page.intent.question,
            )}
            <span class="faint mono">{page.intent.status}</span>
          </dd>
          <dt>Attempts</dt>
          <dd>
            {#if page.attempts.length === 0}<span class="none">None.</span>{/if}
            <ul class="lines">
              {#each page.attempts as attempt (attempt.attemptId)}
                <li>
                  {@render link(
                    attemptPlace(attempt.attemptId),
                    `Attempt ${String(attempt.number)}`,
                  )}
                  <span class="faint"
                    >· {attempt.verdict ?? attempt.status} · {attempt.worker} ·
                    <When at={attempt.startedAt} /></span
                  >{#if attempt.attemptId === finding.sourceAttemptId}<span
                      class="tag">confirmed it</span
                    >{/if}
                </li>
              {/each}
            </ul>
          </dd>
          <dt>Observations</dt>
          <dd>
            {#if page.observations.length === 0}<span class="none"
                >None recorded on this target under these ids.</span
              >{/if}
            <ul class="lines">
              {#each page.observations as observation (observation.observationId)}
                <li data-observation={observation.observationId}>
                  {@render link(
                    intentPlace(
                      observation.goalId,
                      observation.intentId,
                      observation.observationId,
                    ),
                    observation.observationId,
                    "mono",
                  )}
                  <span class="faint">· {observation.outcome}</span>
                  {#if observation.goalId !== finding.sourceGoal.goalId}<span
                      class="faint"
                      >· goal {observation.goalTitle}{observation.goalEnded
                        ? " (ended)"
                        : ""}</span
                    >{/if}
                  <span class="line">{observation.line}</span>
                  {#if observation.contested !== undefined}<span
                      class="contested"
                      data-part="contested"
                      ><IconWarning width="11" height="11" />{contestedLine(
                        observation.contested,
                      )}</span
                    >{/if}
                </li>
              {/each}
            </ul>
          </dd>
          <dt>Requests</dt>
          <dd>
            {#if shown.evidenceIds.length === 0}<span class="none">None.</span
              >{:else}<span class="mono">{shown.evidenceIds.join(" · ")}</span
              >{/if}
            {#if contestedRequests.size > 0}
              <ul class="lines contested-requests">
                {#each [...contestedRequests] as [id, mark] (id)}
                  <li data-request={id}>
                    <span class="contested" data-part="contested"
                      ><IconWarning width="11" height="11" /><span
                        ><span class="mono">{id}</span
                        >{`, cited by ${mark.observationId}: ${findingContestedRequestWords(mark.observationId)}`}</span
                      ></span
                    >
                  </li>
                {/each}
              </ul>
            {/if}
          </dd>
        </dl>
      </section>

      <section
        id="finding-history"
        class="block wide"
        aria-label="History"
        data-part="history"
      >
        <h2 class="caps">
          History <span class="k"
            >{page.history.length + (withdrawn ? 1 : 0)}</span
          >
        </h2>
        <ol class="history">
          {#if withdrawn}
            <!-- The withdrawal is its own line, newest, and not a revision (F6a review 1, L2). -->
            <li class="rev-row withdrawal" data-part="withdrawal-line">
              <span class="rn"><IconArchive width="12" height="12" /></span>
              <span class="rwhen"><When at={finding.withdrawnAt ?? 0} /></span>
              <span class="rwhat">
                Withdrawn: {finding.withdrawReason}
                <span class="faint">
                  · not a revision: revision {finding.revision} stays current</span
                >
              </span>
              <span class="rby faint">You · the operator</span>
              <span class="ropen"></span>
            </li>
          {/if}
          {#each page.history as revision (revision.revision)}
            {@const changes = revisionChanges(revision, before(revision))}
            <li
              class={[
                "rev-row",
                revision.revision === shown.revision && "shown",
              ]}
            >
              <span class="rn mono">{revision.revision}</span>
              <span class="rwhen"><When at={revision.createdAt} /></span>
              <span class="rwhat">
                {revision.whatChanged}
                {#if changes.length > 0}<span class="faint">
                    · changed {changes.join(", ")}</span
                  >{/if}
                {#if page.report !== null && page.report.sourceRevision === revision.revision}<span
                    class="chip"
                    data-part="report-source">Report written from this</span
                  >{/if}
              </span>
              <span class="rby faint">{revisionAuthor(revision)}</span>
              <span class="ropen">
                {#if revision.revision === shown.revision}
                  <span class="faint">{old ? "Open" : "Current"}</span>
                {:else}
                  {@render link(
                    revisionPlace(
                      revision.revision === finding.revision
                        ? undefined
                        : revision.revision,
                    ),
                    revision.revision === finding.revision ? "Current" : "Open",
                  )}
                {/if}
              </span>
            </li>
          {/each}
        </ol>
      </section>
    {/if}
  </div>
</div>

{#if withdrawing && finding !== undefined}
  <Modal
    title="Withdraw {finding.findingId}?"
    width={520}
    onclose={() => (withdrawing = false)}
  >
    {#snippet body()}
      <p class="copy">
        Agents stop treating it as live: every brief lists it as withdrawn with
        your reason, and the main agent can no longer qualify it. It stays on
        the Findings list, dimmed. A withdrawal cannot be undone.
      </p>
      <label class="field-label" for="finding-withdraw-reason">Reason</label>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea
        id="finding-withdraw-reason"
        rows="3"
        autofocus
        maxlength={WITHDRAW_REASON_MAX_CHARS}
        placeholder="Why it is not a finding to report: a known issue, out of scope, a duplicate…"
        bind:value={reason}
        disabled={findings.busy}></textarea>
      {#if findings.withdrawDetail !== ""}
        <div class="banner-wrap">
          <Banner tone="danger">{findings.withdrawDetail}</Banner>
        </div>
      {/if}
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (withdrawing = false)}
        >Cancel</Button
      >
      <!-- A normal primary action, not a red one: nothing is deleted (A14 board). -->
      <Button
        variant="primary"
        loading={findings.busy}
        disabled={reason.trim() === ""}
        onclick={() => void withdraw()}
      >
        <IconArchive width="12" height="12" /> Withdraw
      </Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .page {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: auto;
    container-type: inline-size;
  }
  .inner {
    box-sizing: border-box;
    max-width: 1180px;
    margin: 0 auto;
    padding: 20px 24px 56px;
    /* Agent text can hold one long unbroken token (a URL, an id, a payload): it wraps
       inside its column rather than run over the next one (F6a review 1, L4). */
    overflow-wrap: anywhere;
  }
  .crumb {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 8px;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-mono);
  }
  .back {
    display: inline-flex;
    padding: 4px;
    border-radius: var(--radius-sm);
    color: var(--icon-muted);
  }
  .back:hover {
    background: var(--bg-layer-02);
  }
  .head {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    margin-bottom: 16px;
    padding-bottom: 16px;
    border-bottom: 1px solid var(--border-base);
  }
  .titles {
    flex: 1;
    min-width: 0;
  }
  h1 {
    display: -webkit-box;
    margin: 0 0 6px;
    overflow: hidden;
    font: 530 20px/28px var(--font-sans);
    letter-spacing: -0.01em;
    color: var(--text-base);
    text-wrap: pretty;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .from {
    margin: 0 0 12px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .from :global(.intent) {
    font-size: 11.5px;
  }
  .ended {
    color: var(--text-faint);
  }
  .sep {
    color: var(--text-faint);
  }
  a {
    color: inherit;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  .rev {
    color: var(--text-base);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 40px;
    margin: 0;
  }
  .meta dt {
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .meta dd {
    margin: 2px 0 0;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .report {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .report.attention {
    color: var(--state-fg-warning);
    font-weight: 530;
  }
  .sub-l {
    color: var(--text-muted);
    font-weight: 400;
  }
  .actions {
    flex: none;
  }
  .actions :global(.label) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .banner-wrap {
    margin: 0 0 14px;
  }
  .quiet {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .none {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
  .card {
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .gone {
    max-width: 560px;
    padding: 18px 20px;
  }
  .gone h2 {
    margin: 0 0 6px;
    font: 530 14px/20px var(--font-sans);
  }
  .gone p {
    margin: 0 0 12px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }

  .grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 32px;
  }
  .block {
    margin-bottom: 28px;
  }
  .caps {
    margin: 0 0 10px;
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .caps .k {
    margin-left: 6px;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
    letter-spacing: 0;
    text-transform: none;
  }
  h3 {
    margin: 14px 0 4px;
    color: var(--text-faint);
    font: 500 10.5px/14px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .prose {
    margin: 0;
    max-width: 640px;
    color: var(--text-base);
    font: 400 13.5px/21px var(--font-sans);
    text-wrap: pretty;
    white-space: pre-wrap;
  }
  .note {
    margin: 0 0 10px;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .markers {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .marker {
    display: grid;
    grid-template-columns: 120px minmax(0, 1fr);
    gap: 12px;
    padding: 10px 0;
    border-top: 1px solid var(--border-muted);
  }
  .mk {
    color: var(--text-faint);
    font: 500 10.5px/18px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .declared {
    margin: 0 0 4px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .result {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin: 0;
    color: var(--text-muted);
    font: 400 12.5px/18px var(--font-sans);
  }
  .result.ok {
    color: var(--text-base);
  }
  .report-text {
    max-height: 480px;
    margin: 0;
    padding: 14px 16px;
    overflow: auto;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 12px/19px var(--font-mono);
    white-space: pre-wrap;
  }
  /* A cited request with a proof row (F6b-2, A14 P1): hover lights its row, click opens it. */
  .cite {
    display: inline;
    margin: 0;
    padding: 0 2px;
    border: 0;
    border-bottom: 1px dotted var(--text-muted);
    border-radius: 2px;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .cite.lit,
  .cite:hover {
    background: var(--bg-base);
    border-bottom-color: var(--text-base);
  }
  .accepted-by {
    margin: 0 0 10px;
    color: var(--text-base);
    font: 500 12.5px/18px var(--font-sans);
  }
  .accepted-by.by-you {
    color: var(--state-fg-warning);
  }
  .folder {
    margin: 0 0 8px;
    color: var(--text-muted);
    font-size: 11.5px;
    overflow-wrap: anywhere;
  }
  .proofs-note {
    margin: 0 0 10px;
    padding: 8px 10px;
    border: 1px dashed var(--border-base);
    border-radius: 6px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .proofs {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0 0 10px;
    padding: 0;
    list-style: none;
  }
  .proof {
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-deep);
  }
  .proof.absent {
    border-style: dashed;
    background: none;
  }
  .proof.lit {
    border-color: var(--text-muted);
    box-shadow: 0 0 0 1px var(--text-muted);
  }
  .proof-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 10px;
    width: 100%;
    padding: 8px 10px;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 400 12.5px/18px var(--font-sans);
    text-align: left;
    cursor: pointer;
  }
  .proof-row:disabled {
    cursor: default;
  }
  .proof-row .req {
    font-weight: 500;
  }
  .proof-row .pname {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--text-muted);
    font-size: 11.5px;
    overflow-wrap: anywhere;
  }
  .proof-row .size,
  .proof-row .missing {
    color: var(--text-muted);
    font-size: 11.5px;
  }
  .proof-text {
    max-height: 360px;
    margin: 0;
    padding: 10px 12px;
    overflow: auto;
    border-top: 1px solid var(--border-base);
    color: var(--text-base);
    font: 400 11.5px/18px var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .trace {
    display: grid;
    grid-template-columns: 140px minmax(0, 1fr);
    gap: 10px 16px;
    margin: 0;
    font: 400 12.5px/19px var(--font-sans);
  }
  .trace dt {
    color: var(--text-faint);
    font: 500 10.5px/19px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .trace dd {
    margin: 0;
    min-width: 0;
    color: var(--text-base);
  }
  .lines {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .lines li + li {
    margin-top: 6px;
  }
  .line {
    display: block;
    color: var(--text-muted);
  }
  .contested {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin-top: 2px;
    color: var(--state-fg-warning);
    font: 400 12px/18px var(--font-sans);
  }
  .contested :global(svg) {
    flex: none;
    align-self: center;
  }
  .contested-requests {
    margin-top: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    height: 20px;
    margin-left: 8px;
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
    vertical-align: 1px;
  }
  .withdrawal .rn {
    display: inline-flex;
    align-items: center;
    color: var(--icon-muted);
  }
  .tag {
    margin-left: 8px;
    padding: 1px 6px;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    color: var(--text-muted);
    font-size: 11px;
  }
  .history {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
  }
  .rev-row {
    display: grid;
    grid-template-columns: 28px 76px minmax(0, 1fr) 220px 64px;
    gap: 12px;
    padding: 9px 12px;
    font: 400 12px/18px var(--font-sans);
    color: var(--text-base);
  }
  .rev-row + .rev-row {
    border-top: 1px solid var(--border-muted);
  }
  .rev-row.shown {
    background: var(--bg-layer-01);
  }
  .rn {
    color: var(--text-muted);
  }
  .rwhen {
    color: var(--text-muted);
  }
  .ropen {
    text-align: right;
  }
  .copy {
    margin: 0 0 14px;
    color: var(--text-muted);
    font: 400 12.5px/19px var(--font-sans);
  }
  .field-label {
    display: block;
    margin-bottom: 6px;
    color: var(--text-base);
    font: 530 12px/16px var(--font-sans);
  }
  textarea {
    display: block;
    box-sizing: border-box;
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    resize: vertical;
    margin-bottom: 10px;
  }
  textarea:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }

  @container (max-width: 900px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
      gap: 0;
    }
    .trace {
      grid-template-columns: minmax(0, 1fr);
      gap: 2px;
    }
    .trace dd {
      margin-bottom: 10px;
    }
    /* Every cell placed by name: left to auto-placement, the text column landed in the
       narrow last track and wrapped one word per line. */
    .rev-row {
      grid-template-columns: 24px minmax(0, 1fr) 56px;
      grid-template-areas:
        "rn when open"
        ". what what"
        ". by by";
      row-gap: 2px;
    }
    .rn {
      grid-area: rn;
    }
    .rwhen {
      grid-area: when;
    }
    .rwhat {
      grid-area: what;
    }
    .rby {
      grid-area: by;
    }
    .ropen {
      grid-area: open;
    }
  }
</style>
