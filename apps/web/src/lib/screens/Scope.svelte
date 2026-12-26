<script lang="ts">
  /**
   * The Scope page: the rules that say what is the client's — the authored entries, the
   * labels set by hand, and the block an agent is given. A4's Scope tab, on its own since
   * the Estate tab beside it was folded into the Surface graph (round estate): what the
   * hunt found, and each asset's scope state, is on that page's rows.
   *
   * Scope is a label, not a gate. An entry here hides nothing: an asset no entry covers is
   * kept and shown on the graph as "not covered", and the rail's badge on this page counts
   * those — the ones that wait for a decision. The page says the same number in words, with
   * a link to the graph filtered to them (round estate fix 1, L5).
   *
   * **Colour stays out of it: out of scope is not an error.** The one place danger red
   * appears is the contradiction refusal, which is the one refusal in the flow.
   *
   * ## Where the sentences come from
   *
   * `describeScopeEntry` is imported from `@bit/contracts` — the same function the prompt
   * block is built from. That is the one-renderer rule holding across the boundary rather
   * than being restated here: an entry shown as bare text in one place and as its reach in
   * another is how an operator comes to believe `acme.test` means one host.
   *
   * The preview panel does **not** re-render the block. It shows `scope.promptBlock`,
   * which the server produced from the same function both prompt paths call, so what the
   * operator checks is the bytes the agent gets.
   *
   * Under the lists stands what agents may do with a service or files they reach **through**
   * an in-scope host ({@link TargetOption}, round contexts4), with or without a list.
   */
  import {
    ASSET_LABEL_REACH,
    describeScopeEntry,
    HOST_LABEL_REACH,
    type ScopeEntryView,
    type ScopeKind,
  } from "@bit/contracts";
  import { flushSync } from "svelte";

  import type { App } from "../app.svelte";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import ConfirmAction from "../components/ConfirmAction.svelte";
  import PageFrame from "../components/PageFrame.svelte";
  import TargetOption from "../components/TargetOption.svelte";
  import { sessionWhen } from "../conversationChat";
  import { lastSessionSentence } from "../importerChat";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import { assetsText } from "../surfaceGraph";
  import {
    IconClose,
    IconCube,
    IconDownload,
    IconHistory,
    IconPlus,
    IconScroll,
    IconTrash,
  } from "../icons";

  let { app }: { app: App } = $props();

  /**
   * The entry field, so the empty state's buttons can reach it. `undefined` while the Add
   * bar is not on screen ({@link addShown}).
   *
   * "Add an entry by hand" and the panel's "Add the first entry" both hand the operator the
   * field they name ({@link toEntryField}) rather than only setting a state flag. An earlier
   * version assigned `entryValue = ""` to an already-empty field, which is the design's
   * "action that appears to work and does nothing" on the first screen a new target shows.
   */
  let entryField = $state<HTMLInputElement | undefined>(undefined);

  let scope = $derived(app.viewScope);

  /** The rail badge's own figure: the assets no entry and no label covers. */
  let uncovered = $derived(app.navCount("assets") ?? 0);
  let uncoveredPlace = $derived<Place>({
    kind: "surface",
    targetId: app.viewTargetId,
    query: "scope:uncovered",
  });
  const followUncovered = (event: MouseEvent): void => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, uncoveredPlace);
  };

  /**
   * The target the operator asked to type an entry on, from the empty state, or `""`.
   *
   * A6 D1 draws an empty scope as the empty state and the strip, and no Add bar: the bar is
   * what **Add an entry by hand** opens. With the bar always there the button could only
   * focus a field already on screen, and the empty state read as a form with a heading.
   * Held as a target id rather than a flag, so asking on one target does not open the bar on
   * the next one's empty state.
   */
  let handEntryFor = $state("");

  /**
   * Whether the Add bar is on screen: always once there are entries, and on an empty scope
   * once it was asked for or used on this target ({@link keepAddBar}) — or while it holds a
   * value or a refusal, which is what keeps a delete's refusal in view.
   *
   * A bar once in the operator's hands stays there for that target. It used to stay on an
   * emptied scope only while it held text, so erasing a half-typed entry after deleting the
   * last one unmounted the field being typed in and dropped focus to `<body>`.
   */
  let addShown = $derived(
    scope !== undefined &&
      (scope.entries.length > 0 ||
        handEntryFor === app.viewTargetId ||
        app.entryValue.trim() !== "" ||
        app.scopeRefusal !== ""),
  );

  /** Marks the bar as asked for on this target, when its field is focused or typed in. */
  const keepAddBar = (): void => {
    handEntryFor = app.viewTargetId;
  };

  /**
   * Hands the operator the entry field: opens the Add bar if the empty state is hiding it,
   * then focuses the field. `flushSync` mounts the bar inside this click, so the field the
   * button names is focused by the click that named it rather than a frame later.
   */
  const toEntryField = (): void => {
    keepAddBar();
    flushSync();
    entryField?.scrollIntoView({ block: "nearest" });
    entryField?.focus();
  };

  /**
   * Adds the typed entry, then gives the field back for the next one.
   *
   * The Add button is disabled while the call is out (`loading`), and a browser drops focus
   * from a control that becomes disabled to `<body>` — so a click on Add left the operator
   * nowhere, with the next entry needing a click back into the field. Focus returns only if
   * it is still in the form or was dropped like that: an operator who has moved on to
   * another control while the call was out keeps it.
   */
  const addEntry = async (form: HTMLFormElement): Promise<void> => {
    await app.addScopeEntry();
    const now = document.activeElement;
    if (now === null || now === document.body || form.contains(now)) {
      entryField?.focus();
    }
  };

  /**
   * The entry the delete dialog is asking about, read from the entries as they are now.
   * `undefined` when no question is open, and also when the entry it named has gone.
   */
  let entryToRemove = $derived(
    scope?.entries.find((entry) => entry.entryId === app.scopeEntryToRemove),
  );

  const KINDS: ReadonlyArray<{
    readonly id: ScopeKind;
    readonly label: string;
  }> = [
    { id: "subtree", label: "Apex and subdomains" },
    { id: "host", label: "Host only" },
    { id: "cidr", label: "Address block" },
  ];
</script>

<PageFrame
  title="Scope"
  description="The client's estate, as you authored it. These entries are only ever written with your say-so. What the hunt has found is on the Surface graph, each asset with its scope."
  centered={app.drawerHidden}
  detailTitle="What the agent is told"
  detailOpen={app.scopeBlockOpen && scope !== undefined}
  onclosedetail={() => (app.scopeBlockOpen = false)}
>
  {#snippet actions()}
    <!-- The block the agent is given is behind a button rather than beside the lists: it
         is the thing to check before a hunt, not the thing to read on every visit, and a
         column of its own took the width the entries need. -->
    {#if scope !== undefined}
      <!-- With entries, the importer's entry point lives here (A6 D1); with none it is
           the empty state's primary button, and a second one up here would be two
           buttons for the one decision. -->
      {#if scope.entries.length > 0}
        <Button
          variant="outline"
          size="page"
          onclick={() => app.openImporter()}
        >
          <IconDownload width="13" height="13" />
          Auto-load…
        </Button>
      {/if}
      <Button
        variant="outline"
        size="page"
        expanded={app.scopeBlockOpen}
        onclick={() => (app.scopeBlockOpen = !app.scopeBlockOpen)}
      >
        <IconScroll width="13" height="13" />
        What the agent is told
      </Button>
    {/if}
  {/snippet}

  {#snippet body()}
    {#if app.scopeState === "failed"}
      <div class="notice">
        <Banner tone="danger">{app.scopeDetail}</Banner>
        <Button onclick={() => void app.loadScope(app.viewTargetId)}>
          Try again
        </Button>
      </div>
    {:else if scope === undefined}
      <p class="quiet" role="status">Reading this target's scope…</p>
    {:else}
      <div class="scope">
        {#if uncovered > 0}
          <p class="uncovered">
            {assetsText(uncovered)}
            {uncovered === 1 ? "is" : "are"} not covered by any rule.
            <a href={pathOf(uncoveredPlace)} onclick={followUncovered}
              >{uncovered === 1 ? "Show it" : "Show them"} on the Surface graph</a
            >
          </p>
        {/if}
        <div class="lists">
          <!-- The two authored lists. Every row spells out what it covers, in the same
               words the agent's prompt uses, from the same renderer. -->
          {#if scope.entries.length === 0}
            <!--
              A6 D1's empty state: no entry at all, in either list. Two lists reading "None."
              and a form are what an empty scope looked like before, and said nothing about
              how to get one.

              Both buttons are the same decision made two ways. The importer is a page; the
              hand entry is the Add bar, which D1 keeps off an empty scope until this
              button opens it — then it hands the operator the field it names (`addShown`).
              `data-focus-fallback` because deleting the last entry lands here: the lists
              it was in are gone with it.
            -->
            <div
              class="empty scope-empty"
              role="group"
              aria-label="No scope authored for this target"
              tabindex="-1"
              data-focus-fallback
            >
              <IconCube width="28" height="28" />
              <p class="empty-lead">No scope authored for this target</p>
              <p class="empty-more">
                Hand the program's pages to the importer and it drafts the in
                and out entries with you, or type the first entry yourself.
              </p>
              <div class="empty-actions">
                <Button
                  variant="primary"
                  size="page"
                  onclick={() => app.openImporter()}
                >
                  <IconDownload width="14" height="14" />
                  Auto-load scope…
                </Button>
                <Button size="page" variant="outline" onclick={toEntryField}>
                  <IconPlus width="14" height="14" />
                  Add an entry by hand
                </Button>
              </div>
            </div>
          {:else}
            {#each [{ effect: "in", heading: "In scope" }, { effect: "out", heading: "Out of scope" }] as section (section.effect)}
              {@const rows = scope.entries.filter(
                (entry) => entry.effect === section.effect,
              )}
              <!-- `data-focus-fallback`: this list outlives any one of its rows, so it is
                 where focus lands when the `×` that opened the delete question is
                 deleted along with its row. See Modal. -->
              <div
                class={["list", rows.length === 0 && "none"]}
                style:--rows={Math.min(rows.length, 2)}
                role="group"
                aria-label={section.heading}
                tabindex="-1"
                data-focus-fallback
              >
                <div class="list-head">
                  <span class="list-label">{section.heading}</span>
                  <span class="mono list-count"
                    >{rows.length}
                    {rows.length === 1 ? "entry" : "entries"}</span
                  >
                </div>
                {#if rows.length === 0}
                  <p class="quiet-small">None.</p>
                {:else}
                  <ul class="entries">
                    {#each rows as entry (entry.entryId)}
                      <li class="entry">
                        <span class="entry-value mono">{entry.value}</span>
                        <span class="entry-covers"
                          >{describeScopeEntry(entry).slice(
                            entry.value.length + 1,
                          )}</span
                        >
                        {#if entry.source === "imported"}
                          <!-- An imported entry and a typed one are identical to the
                             matcher and must be distinguishable here, because "read this
                             list before you start" is only a real step if the rows that
                             need reading are the ones a machine wrote. -->
                          <span
                            class="imported"
                            title={entry.note ?? "Imported"}>Imported</span
                          >
                        {/if}
                        <div class="spacer"></div>
                        <button
                          class="remove"
                          aria-label={`Remove ${entry.value}`}
                          disabled={app.scopeBusy}
                          onclick={() =>
                            app.askToRemoveScopeEntry(entry.entryId)}
                        >
                          <IconClose width="13" height="13" />
                        </button>
                      </li>
                    {/each}
                  </ul>
                {/if}
              </div>
            {/each}
          {/if}

          {#if scope.hostLabels.length > 0 || scope.assetLabels.length > 0}
            <div
              class="list by-hand"
              style:--rows={Math.min(
                scope.hostLabels.length + scope.assetLabels.length,
                2,
              )}
            >
              <div class="list-head">
                <span class="list-label">Set by hand</span>
                <span class="mono list-count"
                  >{scope.hostLabels.length + scope.assetLabels.length}</span
                >
              </div>
              <p class="quiet-small">
                These beat the lists above for the subject they name, and never
                change the lists themselves.
              </p>
              <ul class="entries">
                {#each scope.hostLabels as label (label.host)}
                  <li class="entry">
                    <span class="entry-value mono">{label.host}</span>
                    <span class="entry-covers"
                      >{label.state === "in" ? "in scope" : "excluded"} — {HOST_LABEL_REACH}</span
                    >
                    <div class="spacer"></div>
                    <button
                      class="remove"
                      aria-label={`Clear the label on ${label.host}`}
                      disabled={app.scopeBusy}
                      onclick={() =>
                        void app.labelScope({
                          subject: { _tag: "host", host: label.host },
                          state: "cleared",
                        })}
                    >
                      <IconClose width="13" height="13" />
                    </button>
                  </li>
                {/each}
                {#each scope.assetLabels as label (label.assetId)}
                  <li class="entry">
                    <span class="entry-value mono">{label.identity}</span>
                    <span class="entry-covers"
                      >{label.state === "in" ? "in scope" : "excluded"} — {ASSET_LABEL_REACH}</span
                    >
                    <div class="spacer"></div>
                    <button
                      class="remove"
                      aria-label={`Clear the label on ${label.identity}`}
                      disabled={app.scopeBusy}
                      onclick={() =>
                        void app.labelScope({
                          subject: { _tag: "asset", assetId: label.assetId },
                          state: "cleared",
                        })}
                    >
                      <IconClose width="13" height="13" />
                    </button>
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
        </div>

        {#if app.lastImporterSession !== undefined}
          {@const last = app.lastImporterSession}
          <!--
            A6 D1's strip, at the bottom of the tab beside the Add bar, **whether or not the
            scope has entries**. D1's caption: "On a target that already has entries this
            strip is the only thing that changes; the primary button moves into the Scope
            tab's header." It is not inside the empty state, because a session that wrote
            anything has removed the empty state, and a strip behind it could then only name
            a session that wrote nothing.

            Sessions are sticky per target, so an abandoned one is named here rather than
            left for the operator to start a second beside it. What it says is about what
            the session did (running, wrote nothing, wrote this much) and never about what
            was said: the server keeps none of that.

            "Continue" selects the session and opens the page; it does not prompt it.
          -->
          <!-- While it is the only bar at the bottom it spans the column under the centred
               empty state, as D1 draws it; once the Add bar is there it keeps that bar's
               width, so the two stack as one column. -->
          <div
            class={["last-session", !addShown && "wide"]}
            role="group"
            aria-label="Last importer session"
          >
            <IconHistory width="14" height="14" />
            <span class="last-text"
              >Last importer session
              <span class="mono last-when"
                >{sessionWhen(last.openedAt, Date.now())}</span
              >
              {lastSessionSentence(last)}</span
            >
            <Button
              variant="outline"
              size="sm"
              onclick={() => app.openImporter(last.sessionId)}
            >
              Continue that session
            </Button>
          </div>
        {/if}

        {#if addShown}
          <form
            class="add"
            onsubmit={(event) => {
              event.preventDefault();
              void addEntry(event.currentTarget);
            }}
          >
            <span class="list-label">Add an entry</span>
            <div class="add-row">
              <div class="toggle">
                <button
                  type="button"
                  class={["toggle-half", app.entryEffect === "in" && "on"]}
                  aria-pressed={app.entryEffect === "in"}
                  onclick={() => (app.entryEffect = "in")}>In</button
                >
                <button
                  type="button"
                  class={["toggle-half", app.entryEffect === "out" && "on"]}
                  aria-pressed={app.entryEffect === "out"}
                  onclick={() => (app.entryEffect = "out")}>Out</button
                >
              </div>
              <select
                bind:value={app.entryKind}
                aria-label="What this entry covers"
              >
                {#each KINDS as kind (kind.id)}
                  <option value={kind.id}>{kind.label}</option>
                {/each}
              </select>
              <input
                class="mono value"
                type="text"
                bind:this={entryField}
                bind:value={app.entryValue}
                onfocus={keepAddBar}
                oninput={keepAddBar}
                placeholder="acme.test"
                aria-label="Host, apex or address block"
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={app.scopeBusy}
                disabled={app.entryValue.trim() === ""}
              >
                Add
              </Button>
            </div>
            <!-- What this entry will mean, before it is added. The same sentence the row
               will show and the agent will read. -->
            {#if app.entryValue.trim() !== ""}
              <p class="preview-line mono">
                {describeScopeEntry({
                  kind: app.entryKind,
                  value: app.entryValue.trim(),
                })}{app.entryEffect === "out" ? " — excluded" : ""}
              </p>
            {/if}
            {#if app.scopeRefusal !== ""}
              <div
                class={[
                  "refusal",
                  app.scopeRefusalContradiction && "contradiction",
                ]}
                role="alert"
              >
                {app.scopeRefusal}
              </div>
            {/if}
          </form>
        {/if}
      </div>
      <div class="reached-through">
        <TargetOption
          option={app.targetOption}
          targetId={app.viewTargetId}
          onplace={(place) => void applyPlace(app, place)}
        />
      </div>
    {/if}
  {/snippet}

  {#snippet detail()}
    {#if scope !== undefined}
      {#if scope.promptBlock === null}
        <!-- A4's empty state. An empty scope says so plainly rather than showing
             "In scope: (nothing)" — which is what the agent would otherwise be told,
             and it would read as "you may touch nothing." -->
        <div class="preview-empty">
          <IconCube width="24" height="24" />
          <p class="empty-lead">No scope authored for this target</p>
          <p class="empty-more">
            The hunt still runs and still records everything it finds — it just
            arrives labelled <span class="mono">not covered</span>, and the
            agent is told nothing about the client's estate.
          </p>
          <Button
            variant="primary"
            size="sm"
            onclick={() => {
              // The panel overlays the page below 1280px, so it has to get out of the
              // way of the field this button names before the field is focused.
              app.scopeBlockOpen = false;
              toEntryField();
            }}
          >
            <IconPlus width="13" height="13" />
            Add the first entry
          </Button>
        </div>
      {:else}
        <div class="preview">
          <pre class="block">{scope.promptBlock}</pre>
          <ul class="notes">
            <li>
              A planner round gets the same block without the
              <span class="mono">record_asset</span> line.
            </li>
            <li>
              An agent already running keeps the lists it was given; the next
              round gets these. A change to what agents may do with what they
              reach through a host is told to running workers too.
            </li>
          </ul>
        </div>
      {/if}
    {/if}
  {/snippet}
</PageFrame>

{#if entryToRemove !== undefined}
  {@const entry = entryToRemove}
  <ConfirmAction
    title={`Delete the entry ${entry.value}?`}
    tone="danger"
    confirmLabel="Delete entry"
    workingLabel="Deleting…"
    cancelLabel={entry.effect === "out" ? "Keep it out" : "Cancel"}
    working={app.scopeBusy}
    onconfirm={() => void app.confirmRemoveScopeEntry()}
    oncancel={() => app.cancelRemoveScopeEntry()}
  >
    {#snippet icon()}
      <IconTrash width="13" height="13" />
    {/snippet}
    {#snippet body()}
      {@render removeConsequences(entry)}
    {/snippet}
  </ConfirmAction>
{/if}

<!--
  What deleting an entry does, and nothing it does not.

  Every sentence here is checked against the delete path: `DELETE FROM scope_entries`, one
  `scope.entry.removed` event, and a re-derived prompt block. No asset row, host label or
  asset label is written, and a verdict is derived at read time by `scopeStateOf`, so the
  consequences are the ladder's: a hand label beats the entries, `out` beats `in`, and a
  subject nothing covers is "not covered". There is deliberately no count of the assets
  affected and no promise of an undo, because no contract carries either.
-->
{#snippet removeConsequences(entry: ScopeEntryView)}
  <p class="lead">
    {#if entry.effect === "in"}
      This removes <span class="mono">{describeScopeEntry(entry)}</span> from the
      in-scope list. Nothing the hunt found is deleted — every asset stays recorded
      — and what the agent is told is rewritten from the entries that remain.
    {:else}
      This removes <span class="mono">{describeScopeEntry(entry)}</span> from the
      out-of-scope list. Nothing the hunt found is deleted, and what the agent is
      told no longer names it as excluded.
    {/if}
  </p>
  <p class="consequence">
    {#if entry.effect === "in"}
      A host only this entry covered becomes <span class="mono"
        >not covered</span
      >
      — which is not the same as out of scope. A host another entry still covers is
      unaffected.
    {:else}
      Whatever it excluded stops being excluded: anything an in-scope entry also
      covers becomes <span class="mono">in scope</span>, and anything else
      becomes
      <span class="mono">not covered</span>. Deleting it ends the exclusion; it
      does not keep a host out of the hunt.
    {/if}
  </p>
  <p class="aside">
    Labels you set by hand are not touched, and still beat the lists. There is
    no undo here: adding the same entry again restores what it covered.
  </p>
{/snippet}

<style>
  .spacer {
    flex: 1;
  }

  /* ── The page ──────────────────────────────────────────────────────────────── */
  /*
   * The lists take what they need, up to the body PageFrame gives them less the next
   * section's heading: a long list scrolls inside, and the Add form stays under it instead
   * of off the bottom. PageFrame's body is itself the scroller, and what agents may do with
   * what they reach through a host follows (round contexts4) — right under a short list,
   * its heading in sight under a long one.
   *
   * The tab is the page's whole column, and so are the lists, the Add bar and the importer
   * strip (operator, 2026-12-21: the scope table runs full width; it was held to 760px). The
   * empty state centres in `.lists`, which spans the column.
   */
  .scope {
    display: flex;
    flex-direction: column;
    gap: 22px;
    max-height: calc(100% - 64px);
    min-height: 0;
  }
  .reached-through {
    margin-top: 36px;
  }
  .uncovered {
    flex: none;
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .uncovered a {
    color: var(--text-base);
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .uncovered a:hover {
    text-decoration-color: currentColor;
  }
  .uncovered a:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
    border-radius: 2px;
  }
  /* The lists share whatever height is left, each scrolling on its own. When even their
     floors do not fit, they scroll together rather than run under the importer strip. The
     margin and padding leave room for the rows' hover surface, which this would clip. */
  .lists {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: 22px;
    min-height: 0;
    margin: 0 -10px;
    padding: 0 10px;
    overflow-y: auto;
  }
  /*
   * Every list is floored at what it needs to show *itself*: its heading, whatever sits
   * between the heading and the rows, and up to two rows.
   *
   * Shrinking is proportional to length, so without a floor a two-entry list is squeezed
   * to one row beside a sixteen-entry one. A single number for all three lists was not
   * enough, because they do not hold the same things: "Set by hand" has a sentence under
   * its heading, and its rows run to two lines. The parts are named here and the template
   * says how many rows a list has (`--rows`, 0 to 2) and whether it has a lead (`--lead`),
   * so the floor follows the content instead of a measurement of one of the lists.
   *
   * A list with fewer than two rows is floored at the rows it has, so a one-entry list is
   * not padded to the height of two.
   */
  .list {
    --head: 16px;
    --gap: 8px;
    /* One row: 9px of padding above and below an 18px line. */
    --row: 42px;
    --row-gap: 2px;
    --rows: 2;
    /* Height of what sits between the heading and the rows, with the gap that follows it. */
    --lead: 0px;
    display: flex;
    flex: 0 1 auto;
    flex-direction: column;
    gap: var(--gap);
    min-height: calc(
      var(--head) + var(--gap) + var(--lead) + var(--rows) * var(--row) +
        max(var(--rows) - 1, 0) * var(--row-gap)
    );
  }
  /* A row of "Set by hand" is longer than the ones above and wraps to two lines. */
  .list.by-hand {
    --row: 54px;
    /* The 20px sentence, and the gap before the rows. */
    --lead: 28px;
  }
  /* "None." is the whole body of an empty list: a 20px line and its gap, not a row. */
  .list.none {
    --rows: 0;
    --lead: 28px;
  }
  .list-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
  }
  .list-label {
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  .list-count {
    font: 400 12px/16px var(--font-mono);
    color: var(--text-muted);
  }
  .entries {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-height: 0;
    /* The rows' hover surface bleeds out of the page's edge by their own padding, so their
       text is on it. It is on this list rather than on each row because the list scrolls,
       and a scroller clips whatever a child pushes outside of it. */
    margin: 0 -10px;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  .entry {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 9px 10px;
    border-radius: var(--radius-md);
  }
  .entry:hover {
    background: var(--overlay-hover);
  }
  .entry-value {
    /* A third of the row, so a long host reads on one line now the row is the column's width. */
    flex: 0 0 clamp(200px, 33%, 480px);
    font: 500 13px/18px var(--font-mono);
    color: var(--text-base);
    overflow-wrap: anywhere;
  }
  /* The sentence, never bare text: it is what the entry reaches, in words. */
  .entry-covers {
    flex: 1;
    font: 400 12px/18px var(--font-sans);
    color: var(--text-muted);
  }
  .imported {
    flex: none;
    padding: 1px 6px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-xs);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .remove {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--icon-faint);
    cursor: pointer;
  }
  .remove:hover:not(:disabled) {
    background: var(--overlay-pressed);
    color: var(--icon-base);
  }
  .remove:disabled {
    cursor: default;
    opacity: 0.5;
  }

  .add {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 10px;
    padding: 16px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-deep);
  }
  .add-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .toggle {
    display: flex;
    flex: none;
    gap: 3px;
    padding: 3px;
    border: 1px solid var(--border-muted);
    border-radius: var(--radius-md);
    background: var(--bg-base);
  }
  .toggle-half {
    padding: 4px 11px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .toggle-half:hover {
    background: var(--overlay-hover);
  }
  .toggle-half.on {
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-weight: 500;
  }
  select,
  .value {
    min-height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
  }
  .value {
    flex: 1;
    min-width: 180px;
    font-family: var(--font-mono);
    font-size: 13px;
  }
  .preview-line {
    margin: 0;
    font: 400 12px/18px var(--font-mono);
    color: var(--text-muted);
  }

  /*
    The one place danger red appears in this screen.
    A contradiction is the one refusal in the flow; everything else out of scope is a
    label rather than a fault, and colouring those would say otherwise.
  */
  .refusal {
    padding: 10px 11px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    font: 400 12px/17px var(--font-sans);
    color: var(--text-muted);
  }
  .refusal.contradiction {
    border-color: var(--state-border-danger);
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
  }
  /* ── The panel holding the block the agent is given ────────────────────────── */
  .preview {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .block {
    margin: 0;
    padding: 16px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-deep);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .notes {
    display: flex;
    flex-direction: column;
    gap: 7px;
    margin: 0;
    padding-left: 18px;
  }
  .notes li {
    font: 400 11px/17px var(--font-sans);
    color: var(--text-muted);
  }
  .preview-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 32px 24px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-deep);
    color: var(--icon-faint);
    text-align: center;
  }

  /* ── The delete dialog's body ──────────────────────────────────────────────── */
  .lead,
  .consequence,
  .aside {
    margin: 0;
    font: 400 13px/20px var(--font-sans);
    color: var(--text-muted);
    text-wrap: pretty;
  }
  .lead .mono {
    color: var(--text-base);
  }
  .consequence {
    padding: 11px 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-md);
    font-size: 12px;
    line-height: 18px;
  }
  .consequence .mono {
    color: var(--text-base);
  }
  .aside {
    font-size: 12px;
    line-height: 18px;
  }

  /* ── Shared states ────────────────────────────────────────────────────────── */
  .notice {
    display: flex;
    flex-direction: column;
    gap: 12px;
    align-items: flex-start;
  }
  .quiet {
    margin: 0;
    color: var(--text-muted);
  }
  .quiet-small {
    margin: 0;
    font-size: 12px;
    color: var(--text-muted);
  }
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    max-width: 520px;
    margin: 48px auto;
    color: var(--icon-faint);
    text-align: center;
  }
  .empty-lead {
    margin: 0;
    font: 530 20px/28px var(--font-sans);
    color: var(--text-base);
  }
  .empty-more {
    margin: 0;
    font: 400 13px/20px var(--font-sans);
    color: var(--text-muted);
    text-wrap: pretty;
  }
  /* The Scope tab's empty state sits in the lists column, and takes focus when the last
     entry is deleted from under the delete question: no outline for a programmatic one. */
  .scope-empty {
    flex: 1;
    justify-content: center;
    /* D1's own measure: 14px between the parts and a 560px column, so the lead breaks
       after "or" rather than leaving "you, or" to start its second line. */
    gap: 14px;
    max-width: 560px;
    margin: 24px auto;
  }
  .scope-empty:focus {
    outline: none;
  }
  /* D1's strip: a bordered bar under the empty state, text first and the button at the end. */
  .last-session {
    display: flex;
    flex: none;
    align-items: center;
    gap: 10px;
    padding: 11px 13px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 7px;
    background: var(--bg-deep);
    color: var(--icon-muted);
  }
  /* Under the empty state there is no list or Add bar for it to line up with, and D1 runs
     it across the column. */
  .last-session.wide {
    max-width: none;
  }
  .last-text {
    flex: 1;
    font: 400 12px/18px var(--font-sans);
    color: var(--text-muted);
    text-wrap: pretty;
  }
  .last-when {
    color: var(--text-base);
  }
  .empty-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 4px;
  }
</style>
