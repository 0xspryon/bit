<script lang="ts">
  /**
   * A target's facts (A11 F1–F7, findings loop F2): what every agent on the target is told,
   * word for word. The locked prompt block as a list, newest first: each fact with who
   * wrote it, an Edit in place and a Retire that asks once. There is no retired list.
   *
   * Only the operator writes a fact (surface tree ST3b-2): agents save none, so nothing
   * waits here for review. A fact an agent saved and the operator approved before that
   * keeps its line: who saved it, from what, and that it was approved.
   *
   * Credentials are ordinary facts here: nothing is masked.
   */
  import {
    FACT_PROPAGATION_COPY,
    MAX_FACT_CHARS,
    type FactView,
  } from "@bit/contracts";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import MenuButton from "../components/MenuButton.svelte";
  import Modal from "../components/Modal.svelte";
  import When from "../components/When.svelte";
  import {
    IconEllipsisH,
    IconInfoCircle,
    IconPlus,
    IconSearch,
    IconTrash,
  } from "../icons";
  import {
    approvalWords,
    factStart,
    matchingFacts,
    savedBy,
  } from "../factsText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const facts = $derived(app.facts);
  const view = $derived(facts.view);
  const approved = $derived(view?.approved ?? []);
  const empty = $derived(view !== undefined && approved.length === 0);

  let query = $state("");
  const approvedShown = $derived(matchingFacts(approved, query));

  /** "What belongs here": the empty state shows it; later it opens from the subtitle. */
  let guideOpen = $state(false);

  /* ── Writing a fact ────────────────────────────────────────────────────── */
  let composing = $state(false);
  let draft = $state("");
  const openComposer = () => {
    composing = true;
    draft = "";
    editingId = "";
  };
  const closeComposer = () => {
    composing = false;
    draft = "";
  };
  const saveDraft = async () => {
    if (await facts.write(draft.trim())) closeComposer();
  };

  /* ── An approved fact: edit in place, retire ───────────────────────────── */
  let editingId = $state("");
  let editText = $state("");
  let retiring = $state<FactView | undefined>(undefined);

  const startEdit = (fact: FactView) => {
    editingId = fact.id;
    editText = fact.body;
    composing = false;
  };
  const saveEdit = async () => {
    if (await facts.edit(editingId, editText.trim())) editingId = "";
  };
  const retire = async () => {
    const fact = retiring;
    if (fact === undefined) return;
    await facts.retire(fact.id);
    retiring = undefined;
  };

  /* ── Links ─────────────────────────────────────────────────────────────── */
  const follow = (place: Place, event: MouseEvent) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  };
  const goalPlace = (goalId: string): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "overview",
  });
  const intentPlace = (goalId: string, intentId: string): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "intents",
    intent: intentId,
  });
  const attemptPlace = (fact: FactView): Place | undefined =>
    fact.agent?.attemptId == null
      ? undefined
      : {
          kind: "attempt",
          targetId: app.viewTargetId,
          attemptId: fact.agent.attemptId,
          ...(fact.agent.goalId === null ? {} : { goalId: fact.agent.goalId }),
          ...(fact.agent.intentId === null
            ? {}
            : { intentId: fact.agent.intentId }),
        };
  const sourcePlace = (fact: FactView): Place | undefined =>
    fact.source === null
      ? undefined
      : {
          kind: "goal",
          targetId: app.viewTargetId,
          goalId: fact.source.goalId,
          tab: "intents",
          intent: fact.source.intentId,
          observation: fact.source.observationId,
        };
  const tooLong = (text: string) => text.trim().length > MAX_FACT_CHARS;
  const blank = (text: string) => text.trim() === "";
</script>

{#snippet goalAndIntent(fact: FactView)}
  {#if fact.agent !== null && fact.agent.goalId !== null}
    <span class="sep" aria-hidden="true">·</span>
    <a
      class="goal"
      title={fact.agent.goalTitle ?? undefined}
      href={pathOf(goalPlace(fact.agent.goalId))}
      onclick={(event) => follow(goalPlace(fact.agent?.goalId ?? ""), event)}
      >{fact.agent.goalTitle ?? fact.agent.goalId}</a
    >
    {#if fact.agent.intentId !== null}
      <span class="sep" aria-hidden="true">›</span>
      <a
        class="intent mono"
        title={fact.agent.intentQuestion ?? undefined}
        href={pathOf(intentPlace(fact.agent.goalId, fact.agent.intentId))}
        onclick={(event) =>
          follow(
            intentPlace(fact.agent?.goalId ?? "", fact.agent?.intentId ?? ""),
            event,
          )}>{fact.agent.intentQuestion ?? fact.agent.intentId}</a
      >
    {/if}
  {/if}
{/snippet}

{#snippet sourceLink(fact: FactView)}
  {@const place = sourcePlace(fact)}
  {#if fact.source !== null && place !== undefined}
    <a
      class="obs mono"
      href={pathOf(place)}
      onclick={(event) => follow(place, event)}>{fact.source.observationId}</a
    >
  {/if}
{/snippet}

<!-- An approved fact's line: who wrote it, where, from what, how it was approved, when. -->
{#snippet attribution(fact: FactView)}
  {@const attempt = attemptPlace(fact)}
  <p class="by" data-part="attribution">
    <span>{savedBy(fact)}</span>
    {@render goalAndIntent(fact)}
    {#if attempt !== undefined && fact.agent?.attemptNumber != null}
      <span class="sep" aria-hidden="true">·</span>
      <a href={pathOf(attempt)} onclick={(event) => follow(attempt, event)}
        >Attempt {fact.agent.attemptNumber}</a
      >
    {/if}
    {#if fact.source !== null}
      <span class="sep" aria-hidden="true">·</span>
      <span>from {@render sourceLink(fact)}</span>
    {/if}
    {#if fact.agent !== null}
      <span class="sep" aria-hidden="true">·</span>
      <span>{approvalWords(fact)}</span>
    {/if}
    {#if fact.approvedAt !== null}
      <span class="sep" aria-hidden="true">·</span>
      <When at={fact.approvedAt} />
    {/if}
    {#if fact.editedAt !== null}
      <span class="sep" aria-hidden="true">·</span>
      <span>edited by you <When at={fact.editedAt} /></span>
    {/if}
  </p>
{/snippet}

{#snippet composer()}
  <section class="card compose" aria-label="New fact">
    <label class="field-label" for="fact-new">New fact</label>
    <!-- svelte-ignore a11y_autofocus -->
    <textarea
      id="fact-new"
      class="prose"
      rows="3"
      autofocus
      maxlength={MAX_FACT_CHARS}
      placeholder="A few sentences every agent on this target should read"
      bind:value={draft}
      disabled={facts.busy}></textarea>
    <div class="foot">
      <p class="note">
        Plain prose, a few sentences. Saved approved. {FACT_PROPAGATION_COPY}
      </p>
      <div class="buttons">
        <Button size="sm" variant="quiet" onclick={closeComposer}>Cancel</Button
        >
        <Button
          size="sm"
          variant="primary"
          loading={facts.busy}
          disabled={blank(draft) || tooLong(draft)}
          onclick={() => void saveDraft()}>Save fact</Button
        >
      </div>
    </div>
  </section>
{/snippet}

{#snippet guide()}
  <section class="guide" aria-label="What belongs here">
    <h2 class="caps">What belongs here</h2>
    <div class="guide-grid">
      <div class="card worth">
        <h3>Worth storing</h3>
        <p class="lead">
          Things that cost something to learn, or where a wrong version would be
          expensive.
        </p>
        <h4>What only you know</h4>
        <p>
          Accounts, program correspondence, prior duplicates, measured limits,
          things not to touch.
        </p>
        <p class="example">
          Password reset emails reach real users. Do not exercise it.
        </p>
        <h4>What only this app's behaviour reveals</h4>
        <p>
          And that cost an attempt to find out: which header carries the tenant,
          which host honours the session, that an amount is in cents.
        </p>
        <p class="example">
          The tenant identifier is the X-Org header, not the path segment.
        </p>
        <h4>A distilled claim from the target's own documents</h4>
        <p>
          With its quote and link, so every agent reasons from the same sentence
          and the quote survives the page changing.
        </p>
      </div>
      <div class="card not-worth">
        <h3>Not worth storing</h3>
        <p class="lead">
          Anything public and stable: how JWTs work, what cache deception is,
          methodology, the HTTP spec.
        </p>
        <p>
          It is one search away, and a stored copy rots into something the app
          insists on.
        </p>
        <hr />
        <h4>Only you write facts</h4>
        <p>
          Agents save none. What an agent finds out about the target is an
          observation under its goal, and a rule every later worker must follow
          is a constraint a worker proposes: those are on the Constraints page.
        </p>
      </div>
    </div>
  </section>
{/snippet}

<div class={["page", app.drawerHidden && "centered"]}>
  <div class="inner">
    <header class="head">
      <div class="titles">
        <h1>Facts</h1>
        {#if empty}
          <p class="sub">
            What every agent on this target is told, word for word, in every
            prompt: every goal agent, planner and worker gets the same set. Only
            you write them. On a new target, start by writing your test accounts
            and the limits you know: that is how a target is set up.
          </p>
        {:else}
          <p class="sub">
            What every agent on this target is told, word for word.
            <button
              class="link"
              aria-expanded={guideOpen}
              onclick={() => (guideOpen = !guideOpen)}>What belongs here</button
            >
          </p>
        {/if}
      </div>
      <div class="actions">
        {#if !empty && view !== undefined}
          <span class="search-wrap">
            <IconSearch class="search-icon" width="13" height="13" />
            <input
              class="search"
              type="search"
              aria-label="Search facts"
              placeholder="Search facts"
              bind:value={query}
            />
          </span>
        {/if}
        <Button
          size="page"
          variant="primary"
          disabled={view === undefined}
          onclick={() => openComposer()}
        >
          <IconPlus width="12" height="12" /> New fact
        </Button>
      </div>
    </header>

    {#if facts.detail !== ""}
      <div class="notice"><Banner tone="danger">{facts.detail}</Banner></div>
    {/if}

    {#if view === undefined}
      {#if facts.readState === "failed"}
        <Button onclick={() => void facts.load(app.viewTargetId)}
          >Try again</Button
        >
      {:else}
        <p class="quiet" role="status">Reading this target's facts…</p>
      {/if}
    {:else if empty}
      {#if composing}
        {@render composer()}
      {:else}
        <section class="card first">
          <div>
            <h2>No facts yet</h2>
            <p>
              Start with your test accounts and the limits you know. A fact you
              write is approved as you save it, and every agent on this target
              is given it.
            </p>
          </div>
          <Button size="page" variant="primary" onclick={() => openComposer()}>
            <IconPlus width="12" height="12" /> New fact
          </Button>
        </section>
      {/if}
      {@render guide()}
    {:else}
      {#if guideOpen}{@render guide()}{/if}

      <h2 class="caps count">
        Approved <span class="n">{approved.length}</span>
      </h2>

      {#if composing}{@render composer()}{/if}
      {#if approved.length === 0}
        <p class="quiet none">
          No approved facts yet: agents on this target are told there are none.
        </p>
      {:else if approvedShown.length === 0}
        <p class="quiet none">No approved fact matches “{query}”.</p>
      {:else}
        <ul class="list" aria-label="Approved facts">
          {#each approvedShown as fact (fact.id)}
            <li class={["fact", editingId === fact.id && "editing"]}>
              {#if editingId === fact.id}
                <label class="field-label" for="fact-edit">Edit fact</label>
                <!-- svelte-ignore a11y_autofocus -->
                <textarea
                  id="fact-edit"
                  class="prose"
                  rows="3"
                  autofocus
                  maxlength={MAX_FACT_CHARS}
                  bind:value={editText}
                  disabled={facts.busy}></textarea>
                <p class="note with-icon">
                  <IconInfoCircle width="13" height="13" />
                  <span
                    >Saving updates what every agent on this target is told.
                    {FACT_PROPAGATION_COPY} The old wording goes to the Event log.</span
                  >
                </p>
                <div class="foot">
                  {@render attribution(fact)}
                  <div class="buttons">
                    <Button
                      size="sm"
                      variant="quiet"
                      onclick={() => (editingId = "")}>Cancel</Button
                    >
                    <Button
                      size="sm"
                      variant="primary"
                      loading={facts.busy}
                      disabled={blank(editText) ||
                        tooLong(editText) ||
                        editText.trim() === fact.body}
                      onclick={() => void saveEdit()}>Save</Button
                    >
                  </div>
                </div>
              {:else}
                <div class="row">
                  <p class="body">{fact.body}</p>
                  <MenuButton
                    label="Actions for this fact"
                    triggerClass="more"
                    align="end"
                    width={160}
                    items={[
                      { id: "edit", label: "Edit" },
                      { id: "retire", label: "Retire…" },
                    ]}
                    onpick={(id) =>
                      id === "edit" ? startEdit(fact) : (retiring = fact)}
                  >
                    {#snippet trigger()}<IconEllipsisH
                        width="14"
                        height="14"
                      />{/snippet}
                  </MenuButton>
                </div>
                {@render attribution(fact)}
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </div>
</div>

{#if retiring !== undefined}
  <Modal
    title="Retire this fact?"
    width={480}
    onclose={() => (retiring = undefined)}
  >
    {#snippet body()}
      <p class="quote">{factStart(retiring?.body ?? "")}</p>
      <p class="retire-copy">
        It disappears from this page and from what every agent on this target is
        told. New planner rounds, goal-agent turns and workers stop getting it
        from now on. Workers already running keep the facts they started with.
        Retired facts are not kept anywhere you can browse; to bring it back,
        write it again.
      </p>
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (retiring = undefined)}
        >Cancel</Button
      >
      <Button
        variant="danger"
        loading={facts.busy}
        onclick={() => void retire()}
      >
        <IconTrash width="12" height="12" /> Retire fact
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
    max-width: 928px;
    margin: 0 auto;
    padding: 28px 24px 56px;
  }

  .head {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    margin-bottom: 20px;
  }
  .titles {
    flex: 1;
    min-width: 0;
  }
  h1 {
    margin: 0 0 6px;
    font: 530 24px/32px var(--font-sans);
    letter-spacing: -0.01em;
    color: var(--text-base);
  }
  .sub {
    margin: 0;
    max-width: 680px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
  }
  .search-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .search-wrap :global(.search-icon) {
    position: absolute;
    left: 10px;
    color: var(--icon-muted);
    pointer-events: none;
  }
  .search {
    box-sizing: border-box;
    width: 220px;
    height: 34px;
    padding: 0 10px 0 30px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
  }
  .search::placeholder {
    color: var(--text-faint);
  }

  .link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .link:disabled {
    color: var(--text-faint);
    cursor: default;
  }
  a {
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }

  .notice {
    margin-bottom: 16px;
  }
  .quiet {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .none {
    margin: 24px 2px;
  }
  .caps,
  .card {
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }

  /* ── Empty state and "What belongs here" ───────────────────────────────── */
  .first {
    display: flex;
    align-items: center;
    gap: 24px;
    padding: 18px 20px;
  }
  .first > div {
    flex: 1;
    min-width: 0;
  }
  .first h2 {
    margin: 0 0 4px;
    font: 530 14px/20px var(--font-sans);
    color: var(--text-base);
  }
  .first p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .guide {
    margin: 28px 0 24px;
  }
  .guide .caps {
    margin-bottom: 10px;
  }
  .guide-grid {
    display: grid;
    grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
    gap: 16px;
  }
  .guide .card {
    padding: 18px 20px;
    background: transparent;
  }
  .guide h3 {
    margin: 0 0 4px;
    font: 530 13px/18px var(--font-sans);
    color: var(--text-base);
  }
  .guide h4 {
    margin: 16px 0 2px;
    font: 530 12px/16px var(--font-sans);
    color: var(--text-base);
  }
  .guide p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .guide p + p {
    margin-top: 10px;
  }
  .guide .example {
    margin-top: 8px;
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .guide hr {
    margin: 18px 0 0;
    border: 0;
    border-top: 1px solid var(--border-muted);
  }

  /* ── Tabs ──────────────────────────────────────────────────────────────── */
  .count {
    margin: 0 0 10px;
  }
  .n {
    margin-left: 4px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-mono);
  }

  /* ── Text boxes ────────────────────────────────────────────────────────── */
  textarea {
    display: block;
    box-sizing: border-box;
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
    resize: vertical;
    field-sizing: content;
    min-height: 56px;
  }
  /* What is typed here is what agents read: the same type as the facts in the list. */
  textarea.prose,
  .body {
    font: 400 13px/20px var(--font-sans);
  }
  textarea:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .field-label {
    display: block;
    color: var(--text-base);
    font: 530 12px/16px var(--font-sans);
  }
  .fact .field-label {
    margin-bottom: 8px;
  }
  .note {
    flex: 1;
    min-width: 200px;
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
    text-wrap: pretty;
  }
  .note.with-icon {
    display: flex;
    gap: 8px;
    margin-top: 10px;
    color: var(--text-muted);
  }
  .note.with-icon :global(svg) {
    flex: none;
    margin-top: 2px;
  }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    flex-wrap: wrap;
  }
  .foot {
    margin-top: 12px;
  }
  .buttons {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  .buttons :global(.label) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }
  .actions :global(.label) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }

  .compose {
    margin-bottom: 12px;
    padding: 14px 16px;
  }

  /* ── The approved list ─────────────────────────────────────────────────── */
  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .list {
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .fact {
    padding: 14px 16px;
  }
  .fact + .fact {
    border-top: 1px solid var(--border-muted);
  }
  .fact.editing {
    background: var(--bg-layer-02);
  }
  .row {
    display: flex;
    align-items: flex-start;
    gap: 16px;
  }
  .body {
    flex: 1;
    min-width: 0;
    max-width: 720px;
    margin: 0;
    color: var(--text-base);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .row :global(.more) {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 22px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .row :global(.more:hover),
  .row :global(.more[aria-expanded="true"]) {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  .by {
    display: flex;
    align-items: baseline;
    gap: 2px 6px;
    flex-wrap: wrap;
    flex: 1;
    min-width: 0;
    margin: 6px 0 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .foot .by {
    margin-top: 0;
  }
  .by a {
    color: var(--text-muted);
  }
  .sep {
    color: var(--icon-faint);
  }
  /* A goal's title and an intent's question are sentences: one ellipsised line each, the
     whole text on hover (A11 F7). */
  .goal,
  .intent {
    display: inline-block;
    max-width: 220px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    vertical-align: bottom;
  }
  .intent {
    font-size: 11px;
  }
  .obs {
    font-size: 11px;
  }

  /* ── The retire dialog ─────────────────────────────────────────────────── */
  .quote {
    margin: 0 0 12px;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .retire-copy {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }

  /* Tablet portrait (A11 F7): search and New fact drop under the subtitle, the label
     column narrows, and the guide's two cards stack. */
  @container (max-width: 800px) {
    .head {
      flex-direction: column;
      gap: 12px;
    }
    .guide-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .goal,
    .intent {
      max-width: 180px;
    }
  }
</style>
