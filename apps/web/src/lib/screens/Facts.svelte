<script lang="ts">
  /**
   * A target's facts (A11 F1–F7, findings loop F2): what every agent on the target is told,
   * word for word, and the facts agents saved that wait for the operator's review.
   *
   * Two tabs. **Approved** is the locked prompt block as a list, newest first: each fact
   * with who wrote it, an Edit in place and a Retire that asks once. **Pending approval**
   * holds what agents saved with `register_fact`: nothing waits on it, no agent is given a
   * pending fact, and each card is approved as written, edited and approved, or declined
   * with a required reason — one at a time, or several together with one reason. A decline
   * goes to the Event log and nowhere else: there is no declined list and no retired list.
   *
   * Credentials are ordinary facts here: nothing is masked.
   */
  import {
    FACT_PROPAGATION_COPY,
    MAX_FACT_CHARS,
    MAX_FACT_REASON_CHARS,
    type FactView,
  } from "@bit/contracts";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import MenuButton from "../components/MenuButton.svelte";
  import Modal from "../components/Modal.svelte";
  import When from "../components/When.svelte";
  import {
    IconCheck,
    IconEllipsisH,
    IconInfoCircle,
    IconPencil,
    IconPlus,
    IconSearch,
    IconTrash,
  } from "../icons";
  import {
    agentName,
    agentNameCapital,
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
  const pending = $derived(view?.pending ?? []);
  const empty = $derived(
    view !== undefined && approved.length === 0 && pending.length === 0,
  );

  /** Which tab shows. The rail's count leads to what is waiting, so that tab opens first. */
  let tab = $state<"approved" | "pending" | undefined>(undefined);
  const shown = $derived(tab ?? (pending.length > 0 ? "pending" : "approved"));

  let query = $state("");
  const approvedShown = $derived(matchingFacts(approved, query));
  const pendingShown = $derived(matchingFacts(pending, query));

  /** "What belongs here": the empty state shows it; later it opens from the subtitle. */
  let guideOpen = $state(false);

  /* ── Writing a fact ────────────────────────────────────────────────────── */
  let composing = $state(false);
  let draft = $state("");
  /** The composer was opened by "Decline and write a fact…": its text began as the reason. */
  let fromDecline = $state(false);

  const openComposer = (text = "", declined = false) => {
    composing = true;
    draft = text;
    fromDecline = declined;
    tab = "approved";
    editingId = "";
  };
  const closeComposer = () => {
    composing = false;
    draft = "";
    fromDecline = false;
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

  /* ── A pending fact: approve, edit and approve, decline ────────────────── */
  let approvingId = $state("");
  let approveText = $state("");
  /** The card whose decline box is open; "" for none. */
  let decliningId = $state("");
  let reason = $state("");
  /** The cards ticked for one shared decline, and whether its reason box is open. */
  let selected = $state<string[]>([]);
  let bulkOpen = $state(false);
  let bulkReason = $state("");

  const startApprove = (fact: FactView) => {
    approvingId = fact.id;
    approveText = fact.body;
    decliningId = "";
  };
  const approveEdited = async (fact: FactView) => {
    const text = approveText.trim();
    if (await facts.approve(fact.id, text === fact.body ? undefined : text))
      approvingId = "";
  };
  const startDecline = (fact: FactView) => {
    decliningId = fact.id;
    reason = "";
    approvingId = "";
  };
  /** Declines, then — for "Decline and write a fact…" — opens the composer on the reason. */
  const decline = async (
    ids: readonly string[],
    why: string,
    thenWrite: boolean,
  ) => {
    const text = why.trim();
    if (!(await facts.decline(ids, text))) return;
    decliningId = "";
    reason = "";
    selected = selected.filter((id) => !ids.includes(id));
    bulkOpen = false;
    bulkReason = "";
    if (thenWrite) openComposer(text, true);
  };
  const toggle = (id: string) => {
    selected = selected.includes(id)
      ? selected.filter((each) => each !== id)
      : [...selected, id];
    if (selected.length === 0) bulkOpen = false;
  };
  /** The ticked cards that are still waiting, in the page's order. */
  const selectedFacts = $derived(
    pending.filter((fact) => selected.includes(fact.id)),
  );
  const selectedBy = $derived(
    [
      ...new Set(
        selectedFacts.map((fact) =>
          fact.agent === null ? "you" : agentNameCapital(fact.agent),
        ),
      ),
    ].join(" · "),
  );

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
  /** The harness as the operator named it, or its id while the list is not read. */
  const harnessName = (id: string | null): string | null =>
    id === null
      ? null
      : (app.harnesses.find((each) => each.instanceId === id)?.displayName ??
        id);

  $effect(() => {
    // The From line names the harness as the operator named it.
    if (pending.length > 0 && !app.harnessesLoaded) void app.loadHarnesses();
  });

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
    <div class="label-row">
      <label class="field-label" for="fact-new">New fact</label>
      {#if fromDecline}
        <span class="quiet">From your decline reason — edit before saving</span>
      {/if}
    </div>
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
        {#if fromDecline}
          What you declined is already declined. Nothing is saved until you
          press Save fact.
        {:else}
          Plain prose, a few sentences. Saved approved. {FACT_PROPAGATION_COPY}
        {/if}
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
        <h4>Agents save facts too</h4>
        <p>
          When an agent learns something worth keeping it saves it here for your
          review. Until you approve it, no agent is given it, not even the one
          that saved it. Nothing waits on you.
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
            prompt: every goal agent, planner and worker gets the same set.
            Agents can save new ones; a saved fact is given to no agent, not
            even the one that saved it, until you approve it. On a new target,
            start by writing your test accounts and the limits you know: that is
            how a target is set up.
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

      <div class="tabs-row">
        <div class="tabs" role="tablist" aria-label="Facts">
          <button
            role="tab"
            aria-selected={shown === "approved"}
            class={["tab", shown === "approved" && "on"]}
            onclick={() => (tab = "approved")}
            >Approved <span class="n">{approved.length}</span></button
          >
          <button
            role="tab"
            aria-selected={shown === "pending"}
            class={["tab", shown === "pending" && "on"]}
            onclick={() => (tab = "pending")}
            >Pending approval {#if pending.length > 0}<span class="n"
                >{pending.length}</span
              >{/if}</button
          >
        </div>
        {#if shown === "pending" && pending.length > 0}
          <span class="quiet"
            >Newest first · given to no agent until approved</span
          >
        {/if}
      </div>

      {#if shown === "approved"}
        {#if composing}{@render composer()}{/if}
        {#if approved.length === 0}
          <p class="quiet none">
            No approved facts yet: agents on this target are told there are
            none.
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
      {:else}
        {#if selectedFacts.length > 0}
          <section class="card selection" aria-label="Selected facts">
            <div class="selection-row">
              <span class="strong">{selectedFacts.length} selected</span>
              <span class="quiet">{selectedBy}</span>
              <span class="spacer"></span>
              <Button
                size="sm"
                variant="quiet"
                onclick={() => {
                  selected = [];
                  bulkOpen = false;
                }}>Clear selection</Button
              >
              {#if !bulkOpen}
                <Button size="sm" onclick={() => (bulkOpen = true)}
                  >Decline with one reason…</Button
                >
              {/if}
            </div>
            {#if bulkOpen}
              <div class="label-row">
                <label class="field-label" for="fact-bulk-reason"
                  >Why decline {selectedFacts.length === 1
                    ? "this fact"
                    : `these ${String(selectedFacts.length)}`}?</label
                >
                <span class="quiet"
                  >For the Event log. No agent is sent it.</span
                >
              </div>
              <!-- svelte-ignore a11y_autofocus -->
              <textarea
                id="fact-bulk-reason"
                rows="2"
                autofocus
                maxlength={MAX_FACT_REASON_CHARS}
                bind:value={bulkReason}
                disabled={facts.busy}></textarea>
              <div class="foot">
                <p class="note">
                  Each is logged to the Event log with this reason.
                </p>
                <div class="buttons">
                  <Button
                    size="sm"
                    variant="quiet"
                    onclick={() => (bulkOpen = false)}>Cancel</Button
                  >
                  <Button
                    size="sm"
                    disabled={blank(bulkReason) || facts.busy}
                    title={blank(bulkReason)
                      ? "Write a reason first"
                      : undefined}
                    onclick={() =>
                      void decline(
                        selectedFacts.map((fact) => fact.id),
                        bulkReason,
                        true,
                      )}>Decline and write a fact…</Button
                  >
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={blank(bulkReason) || facts.busy}
                    title={blank(bulkReason)
                      ? "Write a reason first"
                      : undefined}
                    onclick={() =>
                      void decline(
                        selectedFacts.map((fact) => fact.id),
                        bulkReason,
                        false,
                      )}>Decline</Button
                  >
                </div>
              </div>
            {/if}
          </section>
        {/if}

        {#if pending.length === 0}
          <p class="quiet none">
            Nothing is waiting for review. When an agent saves a fact it appears
            here.
          </p>
        {:else if pendingShown.length === 0}
          <p class="quiet none">No pending fact matches “{query}”.</p>
        {:else}
          <ul class="cards" aria-label="Facts waiting for review">
            {#each pendingShown as fact (fact.id)}
              {@const who =
                fact.agent === null ? "you" : agentNameCapital(fact.agent)}
              {@const attempt = attemptPlace(fact)}
              <li
                class={[
                  "card",
                  "pending",
                  selected.includes(fact.id) && "ticked",
                ]}
              >
                <header class="p-head">
                  <label class="tick">
                    <input
                      type="checkbox"
                      checked={selected.includes(fact.id)}
                      onchange={() => toggle(fact.id)}
                      aria-label="Select this fact, to decline several together"
                    />
                  </label>
                  <span class="strong"
                    >Saved by {fact.agent === null
                      ? "you"
                      : agentName(fact.agent)}</span
                  >
                  <span class="quiet mono"
                    >register_fact · <When at={fact.createdAt} /></span
                  >
                  <span class="spacer"></span>
                  <span class="quiet not-given"
                    >Not given to any agent until approved</span
                  >
                </header>

                <div class="p-body">
                  {#if approvingId === fact.id}
                    <div class="label-row">
                      <label class="field-label" for="fact-approve"
                        >Edit, then approve</label
                      >
                      <span class="quiet">Starts as {who}'s wording</span>
                      <span class="spacer"></span>
                      <button
                        class="link"
                        disabled={approveText === fact.body}
                        onclick={() => (approveText = fact.body)}
                        >Reset to {who}'s wording</button
                      >
                    </div>
                    <!-- svelte-ignore a11y_autofocus -->
                    <textarea
                      id="fact-approve"
                      class="prose"
                      rows="3"
                      autofocus
                      maxlength={MAX_FACT_CHARS}
                      bind:value={approveText}
                      disabled={facts.busy}></textarea>
                    <p class="quiet wrote">{who} wrote: “{fact.body}”</p>
                  {:else}
                    <p class="body">{fact.body}</p>
                  {/if}

                  <dl class="about">
                    {#if fact.why !== null}
                      <dt>Why it's saved</dt>
                      <dd>{fact.why}</dd>
                    {/if}
                    {#if fact.source !== null}
                      <dt>Source</dt>
                      <dd class="source">{@render sourceLink(fact)}</dd>
                    {/if}
                    {#if fact.agent !== null}
                      <dt>From</dt>
                      <dd class="from">
                        <span class="strong">{who}</span>
                        {#if harnessName(fact.agent.harness) !== null}
                          <span class="sep" aria-hidden="true">·</span>
                          <span>{harnessName(fact.agent.harness)}</span>
                        {/if}
                        {@render goalAndIntent(fact)}
                        {#if fact.agent.attemptNumber !== null}
                          <span class="sep" aria-hidden="true">·</span>
                          <!-- The attempt and its state stay on one line (A11 F7). -->
                          <span class="attempt"
                            >Attempt {fact.agent.attemptNumber}
                            {#if fact.agent.attemptRunning !== null}
                              <span
                                class={[
                                  "state",
                                  fact.agent.attemptRunning && "running",
                                ]}
                                >{fact.agent.attemptRunning
                                  ? "Running"
                                  : "Ended"}</span
                              >
                            {/if}</span
                          >
                        {/if}
                        {#if attempt !== undefined}
                          <span class="sep" aria-hidden="true">·</span>
                          <a
                            href={pathOf(attempt)}
                            onclick={(event) => follow(attempt, event)}
                            >View transcript</a
                          >
                        {/if}
                      </dd>
                    {/if}
                  </dl>
                </div>

                {#if decliningId === fact.id}
                  <div class="p-decline">
                    <div class="label-row">
                      <label class="field-label" for="fact-reason"
                        >Why decline?</label
                      >
                      <span class="quiet"
                        >For the Event log. No agent is sent it.</span
                      >
                    </div>
                    <!-- svelte-ignore a11y_autofocus -->
                    <textarea
                      id="fact-reason"
                      rows="2"
                      autofocus
                      maxlength={MAX_FACT_REASON_CHARS}
                      bind:value={reason}
                      disabled={facts.busy}></textarea>
                    <div class="foot">
                      <p class="note">Logged to the Event log.</p>
                      <div class="buttons">
                        <Button
                          size="sm"
                          variant="quiet"
                          onclick={() => (decliningId = "")}>Cancel</Button
                        >
                        <Button
                          size="sm"
                          disabled={blank(reason) || facts.busy}
                          title={blank(reason)
                            ? "Write a reason first"
                            : undefined}
                          onclick={() => void decline([fact.id], reason, true)}
                          >Decline and write a fact…</Button
                        >
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={blank(reason) || facts.busy}
                          title={blank(reason)
                            ? "Write a reason first"
                            : undefined}
                          onclick={() => void decline([fact.id], reason, false)}
                          >Decline</Button
                        >
                      </div>
                    </div>
                  </div>
                {:else if approvingId === fact.id}
                  <footer class="p-foot">
                    <p class="note">
                      Approve saves your text as an approved fact. {FACT_PROPAGATION_COPY}
                    </p>
                    <div class="buttons">
                      <Button
                        size="sm"
                        variant="quiet"
                        onclick={() => (approvingId = "")}>Cancel</Button
                      >
                      <Button
                        size="sm"
                        variant="primary"
                        loading={facts.busy}
                        disabled={blank(approveText) || tooLong(approveText)}
                        onclick={() => void approveEdited(fact)}
                      >
                        <IconCheck width="12" height="12" /> Approve
                      </Button>
                    </div>
                  </footer>
                {:else}
                  <footer class="p-foot">
                    <p class="note">Nothing waits on this.</p>
                    <div class="buttons">
                      <Button
                        size="sm"
                        variant="quiet"
                        disabled={facts.busy}
                        onclick={() => startDecline(fact)}>Decline</Button
                      >
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={facts.busy}
                        title={FACT_PROPAGATION_COPY}
                        onclick={() => void facts.approve(fact.id)}
                      >
                        <IconCheck width="12" height="12" /> Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={facts.busy}
                        onclick={() => startApprove(fact)}
                      >
                        <IconPencil width="12" height="12" /> Edit and approve
                      </Button>
                    </div>
                  </footer>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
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
  .strong {
    color: var(--text-base);
    font: 530 12px/16px var(--font-sans);
  }
  .none {
    margin: 24px 2px;
  }
  .spacer {
    flex: 1;
  }
  .caps,
  dt {
    margin: 0;
    color: var(--text-faint);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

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
  .tabs-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .tabs {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 3px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
  }
  .tab {
    padding: 5px 12px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    cursor: pointer;
    transition: background var(--dur-hover) ease-out;
  }
  .tab:hover {
    background: var(--overlay-hover);
  }
  .tab.on {
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-weight: 500;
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
  .label-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 8px;
  }
  .field-label {
    display: block;
    color: var(--text-base);
    font: 530 12px/16px var(--font-sans);
  }
  .label-row .field-label {
    margin: 0;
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
  .foot,
  .p-foot {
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
  .list,
  .cards {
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
  .by a,
  .from a,
  .source a {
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

  /* ── Pending cards ─────────────────────────────────────────────────────── */
  .cards {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pending {
    overflow: hidden;
  }
  .pending.ticked {
    border-color: var(--border-strong);
  }
  .p-head {
    display: flex;
    align-items: baseline;
    gap: 4px 10px;
    flex-wrap: wrap;
    padding: 9px 16px;
    background: var(--bg-deep);
  }
  .tick {
    display: inline-flex;
    align-self: center;
  }
  .tick input {
    width: 14px;
    height: 14px;
    margin: 0;
    accent-color: var(--bg-inverse);
    cursor: pointer;
  }
  .p-body {
    padding: 14px 16px 12px;
  }
  .p-body .body {
    max-width: none;
  }
  .wrote {
    margin: 8px 0 0;
    line-height: 18px;
  }
  .about {
    display: grid;
    grid-template-columns: 112px minmax(0, 1fr);
    gap: 10px 12px;
    margin: 12px 0 0;
  }
  dt {
    padding-top: 2px;
  }
  dd {
    margin: 0;
    min-width: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .source {
    padding: 5px 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
  }
  .from {
    display: flex;
    align-items: baseline;
    gap: 2px 6px;
    flex-wrap: wrap;
  }
  .attempt {
    white-space: nowrap;
  }
  .state {
    margin-left: 2px;
    padding: 0 7px;
    border: 1px solid var(--border-base);
    border-radius: 999px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
  }
  .state.running {
    border-color: var(--border-strong);
    color: var(--text-base);
  }
  .p-foot,
  .p-decline {
    padding: 10px 16px;
    border-top: 1px solid var(--border-muted);
  }
  .p-decline {
    background: var(--bg-layer-02);
  }

  .selection {
    margin-bottom: 10px;
    padding: 10px 16px 12px;
    border-color: var(--border-strong);
  }
  .selection-row {
    display: flex;
    align-items: center;
    gap: 6px 10px;
    flex-wrap: wrap;
  }
  .selection .label-row {
    margin-top: 12px;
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
    .about {
      grid-template-columns: 92px minmax(0, 1fr);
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
