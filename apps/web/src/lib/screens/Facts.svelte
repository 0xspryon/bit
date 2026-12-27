<script lang="ts">
  /**
   * A target's facts (A11 F1–F7, findings loop F2): what agents on the target are told,
   * word for word. The locked prompt block as a list, newest first: each fact with who
   * wrote it, an Edit in place and a Retire that asks once. There is no retired list.
   *
   * By node (surface tree ST4): a fact sits on a node of the surface tree, or on the whole
   * target, and is given to every agent whose intent names that node or one below it. The
   * list is grouped by node in tree order, the whole target first, as the Constraints view
   * is; a fact moves to another node from its menu. A fact a fact check disagreed with
   * carries the check's mark — its attempt and reason — until the operator edits it or
   * keeps it as is.
   *
   * A fact is the operator's word: written here, or said in a goal chat, where the goal
   * agent saves it for them (round savepause1) and it shows their words. No agent saves one
   * of its own (surface tree ST3b-2), so nothing waits here for review. A fact an agent saved
   * and the operator approved before that keeps its line: who saved it, from what, and that
   * it was approved.
   *
   * Credentials are ordinary facts here: nothing is masked.
   *
   * A fact has an address of its own (A26): the page scrolls to it and marks it, or says it
   * is no longer there.
   */
  import { tick } from "svelte";

  import {
    FACT_PROPAGATION_COPY,
    MAX_FACT_CHARS,
    WHOLE_TARGET_LABEL,
    type FactView,
  } from "@bit/contracts";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import FromChat from "../components/FromChat.svelte";
  import MenuButton from "../components/MenuButton.svelte";
  import Modal from "../components/Modal.svelte";
  import NodeField from "../components/NodeField.svelte";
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
    factNodeOf,
    factStart,
    matchingGroups,
    savedBy,
  } from "../factsText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const facts = $derived(app.facts);
  const view = $derived(facts.view);
  const groups = $derived(view?.approved ?? []);
  const nodePaths = $derived(view?.nodePaths ?? []);
  const approvedCount = $derived(
    groups.reduce((sum, group) => sum + group.facts.length, 0),
  );
  const empty = $derived(view !== undefined && approvedCount === 0);

  let query = $state("");
  const groupsShown = $derived(matchingGroups(groups, query));

  /* ── The one fact an address opens (A26, S11) ─────────────────────────── */
  let page = $state<HTMLElement>();
  const openHere = $derived(
    groups.some((group) =>
      group.facts.some((each) => each.id === facts.openId),
    ),
  );
  /** The fact the last landing was on, and the one a finished read did not have. */
  let landedId = "";
  let goneId = $state("");
  const gone = $derived(
    facts.openId !== "" && goneId === facts.openId && !openHere,
  );
  $effect(() => {
    const id = facts.openId;
    if (id === "") landedId = "";
    if (id === "" || view === undefined) return;
    if (!openHere) {
      // Only once this visit's read is in: the last visit's page may not have it yet.
      if (!facts.reading && facts.detail === "") goneId = id;
      return;
    }
    if (landedId === id) return;
    landedId = id;
    query = "";
    void tick().then(() =>
      page
        ?.querySelector(`[data-fact="${CSS.escape(id)}"]`)
        ?.scrollIntoView?.({ block: "center" }),
    );
  });

  /** "What belongs here": the empty state shows it; later it opens from the subtitle. */
  let guideOpen = $state(false);

  /* ── Writing a fact ────────────────────────────────────────────────────── */
  let composing = $state(false);
  let draft = $state("");
  let draftNode = $state("");
  const openComposer = () => {
    facts.forget();
    composing = true;
    draft = "";
    draftNode = "";
    editingId = "";
  };
  const closeComposer = () => {
    composing = false;
    draft = "";
    draftNode = "";
  };
  const saveDraft = async () => {
    if (await facts.write(draft.trim(), factNodeOf(draftNode))) closeComposer();
  };

  /* ── An approved fact: edit in place, retire ───────────────────────────── */
  let editingId = $state("");
  let editText = $state("");
  /** The mark the fact showed when its edit began: what the edit answers (ST4 fix 1). */
  let editingMark = $state<string | null>(null);
  let retiring = $state<FactView | undefined>(undefined);
  let moving = $state<FactView | undefined>(undefined);
  let moveNode = $state("");

  const startEdit = (fact: FactView) => {
    facts.forget();
    editingId = fact.id;
    editText = fact.body;
    editingMark = fact.contradicted?.attemptId ?? null;
    composing = false;
  };
  const startMove = (fact: FactView) => {
    facts.forget();
    moving = fact;
    moveNode = fact.nodePath ?? "";
  };
  const move = async () => {
    const fact = moving;
    if (fact === undefined) return;
    if (await facts.move(fact.id, factNodeOf(moveNode))) moving = undefined;
  };
  const keep = (fact: FactView) => {
    facts.forget();
    if (fact.contradicted !== null)
      void facts.keep(fact.id, fact.contradicted.attemptId);
  };
  const pickAction = (id: string, fact: FactView) => {
    if (id === "edit") startEdit(fact);
    else if (id === "move") startMove(fact);
    else if (id === "keep") keep(fact);
    else {
      facts.forget();
      retiring = fact;
    }
  };
  /** A node the last refusal offered: into whichever node field is open. */
  const takeNearest = (path: string) => {
    if (moving !== undefined) moveNode = path;
    else if (composing) draftNode = path;
  };
  /** The fact being edited as the page shows it now: its mark may have moved since. */
  const editedFact = (): FactView | undefined =>
    groups
      .flatMap((group) => group.facts)
      .find((each) => each.id === editingId);
  const saveEdit = async () => {
    if (await facts.edit(editingId, editText.trim(), editingMark)) {
      editingId = "";
      return;
    }
    // Refused (ST4b, ST4 review 2 RV2-L4a): the page re-read, and the editor shows the
    // fact's mark as it is now. The next Save answers that mark — the one on screen — so a
    // newer check's refusal is met once, with its reason in view, not on every Save until
    // Cancel → Edit.
    const now = editedFact();
    if (now !== undefined) editingMark = now.contradicted?.attemptId ?? null;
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
  const checkPlace = (fact: FactView): Place | undefined =>
    fact.contradicted === null
      ? undefined
      : {
          kind: "attempt",
          targetId: app.viewTargetId,
          attemptId: fact.contradicted.attemptId,
          ...(fact.contradicted.goalId === null
            ? {}
            : { goalId: fact.contradicted.goalId }),
          ...(fact.contradicted.intentId === null
            ? {}
            : { intentId: fact.contradicted.intentId }),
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
    {#if fact.fromChat === undefined}
      <span>{savedBy(fact)}</span>
    {:else}
      <FromChat
        from={fact.fromChat}
        targetId={app.viewTargetId}
        onplace={(place) => void applyPlace(app, place)}
      />
    {/if}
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
  {#if fact.fromChat !== undefined}
    <p class="said" data-part="said">“{fact.fromChat.words}”</p>
  {/if}
{/snippet}

<!-- A fact a check disagreed with (ST4): the check's attempt and its one-line reason, and
     the operator's two ways to decide — edit the fact, or keep it as is. -->
{#snippet mark(fact: FactView, editing = false)}
  {@const place = checkPlace(fact)}
  {#if fact.contradicted !== null && place !== undefined}
    <div class="mark" data-part="contradicted">
      <p class="mark-text">
        <span class="mark-k">Contradicted by a check</span>
        <span class="sep" aria-hidden="true">·</span>
        <a href={pathOf(place)} onclick={(event) => follow(place, event)}
          ><span class="mono">{fact.contradicted.attemptId}</span></a
        >
        {#if fact.contradicted.goalTitle !== null}
          <span class="sep" aria-hidden="true">·</span>
          <span class="mark-goal" title={fact.contradicted.goalTitle}
            >{fact.contradicted.goalTitle}</span
          >
        {/if}
        <span class="sep" aria-hidden="true">·</span>
        <When at={fact.contradicted.at} />
      </p>
      <p class="mark-reason">{fact.contradicted.reason}</p>
      <!-- In the editor the mark is what the edit answers: its reason in view, no Keep
           (ST4b, RV2-L4a). -->
      {#if !editing}<p class="mark-foot">
          <span
            >Agents are told the check disagrees until you decide: edit the
            fact, or keep it as it reads.</span
          >
          <Button
            size="sm"
            variant="quiet"
            disabled={facts.busy}
            onclick={() => keep(fact)}>Keep as is</Button
          >
        </p>{/if}
    </div>
  {/if}
{/snippet}

{#snippet refusal()}
  {#if facts.detail !== ""}
    <div class="notice" data-part="refusal">
      <Banner tone="danger">{facts.detail}</Banner>
      {#if facts.nearest.length > 0}
        <p class="nearest">
          Closest nodes:
          {#each facts.nearest as path (path)}
            <button class="near mono" onclick={() => takeNearest(path)}
              >{path}</button
            >
          {/each}
        </p>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet composer()}
  <section class="card compose" aria-label="New fact">
    <label class="field-label" for="fact-node">Where it applies</label>
    <NodeField
      id="fact-node"
      bind:value={draftNode}
      paths={nodePaths}
      disabled={facts.busy}
    />
    <label class="field-label second" for="fact-new">New fact</label>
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
        <h4>Facts are your word</h4>
        <p>
          Write one here, or tell a goal chat something that holds from now on
          and the goal agent saves it for you. No agent saves one of its own:
          what it finds out is an observation under its goal, and a rule every
          later worker must follow is a constraint a worker proposes, on the
          Constraints page.
        </p>
      </div>
    </div>
  </section>
{/snippet}

<div bind:this={page} class={["page", app.drawerHidden && "centered"]}>
  <div class="inner">
    <header class="head">
      <div class="titles">
        <h1>Facts</h1>
        {#if empty}
          <p class="sub">
            What agents on this target are told, word for word, in every prompt.
            A fact sits on the whole target or on one node of its surface: the
            goal agent and every planner stage get them all, and a worker gets
            those on its intent's nodes, above them and on the whole target.
            They are your word. On a new target, start by writing your test
            accounts and the limits you know: that is how a target is set up.
          </p>
        {:else}
          <p class="sub">
            What agents on this target are told, word for word: a fact on a node
            reaches the agents working on it or below it.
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

    {#if moving === undefined}{@render refusal()}{/if}

    {#if view !== undefined && gone}
      <p class="quiet gone" role="status" data-part="gone">
        This fact is no longer there.
      </p>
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
              write is approved as you save it, and given to every agent where
              it applies.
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
        Approved <span class="n">{approvedCount}</span>
      </h2>

      {#if composing}{@render composer()}{/if}
      {#if groupsShown.length === 0}
        <p class="quiet none">No approved fact matches “{query}”.</p>
      {:else}
        {#each groupsShown as group (group.nodePath ?? "")}
          <h2 class="node" data-part="node">
            {#if group.nodePath === null}
              <span class="k">{WHOLE_TARGET_LABEL}</span>
              <span class="inherit"
                >· given to every agent on {app.selected?.name ??
                  "this target"}</span
              >
            {:else}
              <span class="path mono" title={group.nodePath}
                >{group.nodePath}</span
              >
              <span class="inherit">· and everything under it</span>
            {/if}
          </h2>
          <ul class="list" aria-label={group.nodePath ?? WHOLE_TARGET_LABEL}>
            {#each group.facts as fact (fact.id)}
              <li
                class={[
                  "fact",
                  editingId === fact.id && "editing",
                  facts.openId === fact.id && "marked",
                  fact.contradicted !== null && "contradicted",
                ]}
                data-fact={fact.id}
              >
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
                  {@render mark(fact, true)}
                  <p class="note with-icon">
                    <IconInfoCircle width="13" height="13" />
                    <span
                      >Saving updates what agents where it applies are told.
                      {FACT_PROPAGATION_COPY}
                      {fact.contradicted === null
                        ? ""
                        : "It clears the check's mark: you have decided. "}The
                      old wording goes to the Event log.</span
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
                          (editText.trim() === fact.body &&
                            fact.contradicted === null)}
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
                      width={200}
                      items={[
                        { id: "edit", label: "Edit" },
                        { id: "move", label: "Move to another node…" },
                        ...(fact.contradicted === null
                          ? []
                          : [{ id: "keep", label: "Keep as is" }]),
                        { id: "retire", label: "Retire…" },
                      ]}
                      onpick={(id) => pickAction(id, fact)}
                    >
                      {#snippet trigger()}<IconEllipsisH
                          width="14"
                          height="14"
                        />{/snippet}
                    </MenuButton>
                  </div>
                  {@render mark(fact)}
                  {@render attribution(fact)}
                {/if}
              </li>
            {/each}
          </ul>
        {/each}
      {/if}
    {/if}
  </div>
</div>

{#if moving !== undefined}
  <Modal
    title="Move this fact?"
    width={520}
    onclose={() => (moving = undefined)}
  >
    {#snippet body()}
      <p class="quote">{factStart(moving?.body ?? "")}</p>
      <label class="field-label" for="fact-move-node">Move it to</label>
      <NodeField
        id="fact-move-node"
        bind:value={moveNode}
        paths={nodePaths}
        disabled={facts.busy}
      />
      <p class="retire-copy">
        Agents on the new node and below are given it from now on, and agents
        only the old node reached no longer are. Workers running at either place
        are told.
      </p>
      {@render refusal()}
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (moving = undefined)}
        >Cancel</Button
      >
      <Button
        variant="primary"
        loading={facts.busy}
        disabled={factNodeOf(moveNode) === (moving?.nodePath ?? null)}
        onclick={() => void move()}>Move</Button
      >
    {/snippet}
  </Modal>
{/if}

{#if retiring !== undefined}
  <Modal
    title="Retire this fact?"
    width={480}
    onclose={() => (retiring = undefined)}
  >
    {#snippet body()}
      <p class="quote">{factStart(retiring?.body ?? "")}</p>
      <p class="retire-copy">
        It disappears from this page and from what agents on this target are
        told. New planner rounds, goal-agent turns and workers stop getting it
        from now on, and workers running where it applies are told it no longer
        does. Retired facts are not kept anywhere you can browse; to bring it
        back, write it again.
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
  .caps {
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
  /* The one an address opened (A26, S11). */
  .fact.marked {
    border-radius: var(--radius-lg);
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .gone {
    margin: 0 0 16px;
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
  /* The operator's words a goal chat saved it from. */
  .said {
    margin: 2px 0 0;
    color: var(--text-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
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

  /* ── By node (ST4), as the Constraints view groups its rules ─────────────── */
  .node {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
    margin: 18px 0 6px;
    color: var(--text-muted);
    font: 500 12px/18px var(--font-mono);
  }
  .count + .node {
    margin-top: 0;
  }
  .node .k {
    color: var(--text-faint);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .node .path {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .inherit {
    flex: none;
    color: var(--text-faint);
    font: 400 11px/18px var(--font-sans);
  }
  .field-label.second {
    margin: 14px 0 6px;
  }
  .compose > .field-label:first-child {
    margin-bottom: 6px;
  }
  .nearest {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    margin: 8px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .near {
    padding: 0 6px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-size: 11px;
    line-height: 18px;
    cursor: pointer;
  }

  /* ── The contradicted mark (ST4) ───────────────────────────────────────── */
  .mark {
    max-width: 720px;
    margin: 10px 0 0;
    padding: 8px 12px;
    border-left: 2px solid var(--state-border-warning);
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
  }
  .mark p {
    margin: 0;
  }
  .mark p + p {
    margin-top: 4px;
  }
  .mark-text {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 6px;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
  }
  .mark-k {
    color: var(--state-fg-warning);
    font-weight: 600;
  }
  .mark-goal {
    display: inline-block;
    max-width: 220px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    vertical-align: bottom;
  }
  .mark-reason {
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .mark-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 12px;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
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
