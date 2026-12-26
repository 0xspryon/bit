<script lang="ts">
  /**
   * What was reached through a host, in the Surface graph's sheet (round contexts3, A24 R6
   * and R7): its status and impact, its kind and address, what was reached there, and every
   * way in with the observations behind it, newest first.
   *
   * **The one act is Withdraw.** The operator takes one observation's part in one way in
   * back, with a reason, in place under that observation. A refusal is the server's own
   * sentence, and the text stays. The observation itself is not touched.
   *
   * What agents may do with it is set here too ({@link AgentsMay}, round contexts4), whatever
   * the chosen goal reads: that is the target's matter.
   *
   * A goal that may read none of its observations sees what the target knows of it and one
   * sentence; the whole target has them all, each with its goal's name.
   */
  import type {
    ConnectionWithdrawal,
    ServiceOption,
    TargetOptionView,
    WayInObservationView,
    WayInView,
  } from "@bit/contracts";
  import { tick } from "svelte";
  import { SvelteMap } from "svelte/reactivity";

  import { IconClose, IconWarning } from "../icons";
  import { agoText } from "../observationsText";
  import type { Place } from "../place";
  import { routedInApp } from "../placeLink";
  import { SCOPE_CHIP_LABELS } from "../surfaceGraph";
  import {
    KIND_WORDS,
    OTHER_GOAL,
    SHOWS_WORDS,
    wayInText,
    type ReachedGraph,
    type ReachedThing,
  } from "../surfaceReached";
  import AgentsMay from "./AgentsMay.svelte";
  import Button from "./Button.svelte";
  import CopyButton from "./CopyButton.svelte";
  import ReachedArrow from "./ReachedArrow.svelte";
  import ReachedMark from "./ReachedMark.svelte";

  /** What was reached there, before "Show all". */
  const FIRST = 5;

  let {
    thing,
    reached,
    pending,
    wholeTarget,
    target,
    targetId,
    link,
    writing = $bindable(false),
    nodeHref,
    reachedHref,
    observationHref,
    onnode,
    onreached,
    onobservation,
    onwithdraw,
    onoption,
    onplace,
    onclose,
  }: {
    thing: ReachedThing;
    reached: ReachedGraph;
    /** The chosen goal's own view of it has not landed: nothing is said of it yet. */
    pending: boolean;
    wholeTarget: boolean;
    /** The target's own option, which this one follows unless it has its own. */
    target: TargetOptionView;
    targetId: string;
    link: string;
    /** A reason is typed and not sent: a press beside the sheet does not close it. */
    writing?: boolean;
    nodeHref: (path: string) => string;
    reachedHref: (id: string) => string;
    observationHref: (observationId: string) => string;
    onnode: (path: string) => void;
    onreached: (id: string) => void;
    onobservation: (observationId: string, event: MouseEvent) => void;
    /** Resolves to why it was refused, or undefined once it is withdrawn. */
    onwithdraw: (draft: ConnectionWithdrawal) => Promise<string | undefined>;
    /** Resolves to why it was not set, or undefined once it is. */
    onoption: (option: ServiceOption | null) => Promise<string | undefined>;
    onplace: (place: Place) => void;
    onclose: () => void;
  } = $props();

  const view = $derived(thing.view);
  const unknownHere = $derived(!pending && view.status === null);
  /** Read once per answer, so "20m" does not tick under the reader. */
  const now = $derived.by(() => {
    void reached;
    return Date.now();
  });

  /** The services in front of it, from the host's side. */
  const fronts = $derived.by(() => {
    const chain: ReachedThing[] = [];
    let at = thing.frontId;
    while (at !== null) {
      const front = reached.byId.get(at);
      if (front === undefined) break;
      chain.unshift(front);
      at = front.frontId;
    }
    return chain;
  });
  const hostPath = $derived.by(() => {
    const first = (fronts[0] ?? thing).view.behind;
    return "path" in first ? first.path : "";
  });

  let all = $state(false);
  const places = $derived(all ? view.reached : view.reached.slice(0, FIRST));

  /** The open forms, by way in and observation: what is written stays through a re-read. */
  interface Draft {
    readonly text: string;
    readonly refusal: string;
    readonly busy: boolean;
  }
  const drafts = new SvelteMap<string, Draft>();
  $effect(() => {
    writing = [...drafts.values()].some((each) => each.text.trim() !== "");
  });
  const keyOf = (way: WayInView, seen: WayInObservationView): string =>
    `${way.relationshipId}:${seen.observationId}`;
  let sheet = $state<HTMLElement | undefined>(undefined);
  const focusIn = async (key: string, selector: string): Promise<void> => {
    await tick();
    [...(sheet?.querySelectorAll<HTMLElement>("[data-seen]") ?? [])]
      .find((each) => each.dataset["seen"] === key)
      ?.querySelector<HTMLElement>(selector)
      ?.focus();
  };
  /** The whole form in view: its buttons, and the sentence of a refusal. */
  const showForm = (key: string): void =>
    void tick().then(() =>
      sheet
        ?.querySelector(`[data-seen="${key}"] form`)
        ?.scrollIntoView?.({ block: "nearest" }),
    );
  const openForm = (key: string): void => {
    drafts.set(key, { text: "", refusal: "", busy: false });
    void focusIn(key, "textarea").then(() => showForm(key));
  };
  const cancel = (key: string): void => {
    drafts.delete(key);
    void focusIn(key, ".withdraw");
  };
  const withdraw = async (
    way: WayInView,
    seen: WayInObservationView,
  ): Promise<void> => {
    const key = keyOf(way, seen);
    const draft = drafts.get(key);
    if (draft === undefined || draft.busy || draft.text.trim() === "") return;
    drafts.set(key, { ...draft, refusal: "", busy: true });
    const refusal = await onwithdraw({
      relationshipId: way.relationshipId,
      observationId: seen.observationId,
      reason: draft.text.trim(),
    });
    if (refusal !== undefined) {
      drafts.set(key, { text: draft.text, refusal, busy: false });
      showForm(key);
      return;
    }
    drafts.delete(key);
    void focusIn(key, ".seq");
  };

  const follow = (event: MouseEvent, go: () => void): void => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    go();
  };
  const by = (decider: string | null): string =>
    decider === "operator"
      ? " · by you"
      : decider === "triager"
        ? " · by the triager"
        : "";
</script>

{#snippet thingLink(each: ReachedThing)}
  <a
    href={reachedHref(each.id)}
    title={each.view.name}
    onclick={(event) => follow(event, () => onreached(each.id))}
    >{each.view.name}</a
  >
{/snippet}

{#snippet nodeLink(path: string)}
  <a
    class="mono"
    href={nodeHref(path)}
    title={path}
    onclick={(event) => follow(event, () => onnode(path))}>{wayInText(path)}</a
  >
{/snippet}

<aside class="sheet" aria-label="Reached through a host" bind:this={sheet}>
  <div class="inner">
    <nav class="crumbs" aria-label="What this was reached through">
      {@render nodeLink(hostPath)}
      {#each fronts as front (front.id)}
        <span class="sep" aria-hidden="true">›</span>{" "}{@render thingLink(
          front,
        )}
      {/each}
      <span class="sep" aria-hidden="true">›</span>
      <span class="here"
        >reached through this {thing.level === 1 ? "host" : "service"}</span
      >
    </nav>

    <div class="title-row">
      <ReachedArrow />
      <h2>{view.name}</h2>
      {#if thing.scope !== undefined}<span class={["scope", thing.scope]}
          >{SCOPE_CHIP_LABELS[thing.scope]}</span
        >{/if}
      <span class="grow"></span>
      <CopyButton text={link} label="Copy link to this" glyph="link" />
      <button
        type="button"
        class="close"
        aria-label="Close detail"
        title="Close (Esc)"
        onclick={onclose}
      >
        <IconClose width="12" height="12" aria-hidden="true" />
      </button>
    </div>

    {#if pending}
      <p class="quiet" role="status">Reading this goal's observations of it…</p>
    {:else if unknownHere}
      <p class="quiet" data-part="other-goal">
        This goal has no observations of it: the whole-target view shows them.
      </p>
    {:else}
      <div class="state">
        {#if view.status !== null}<ReachedMark status={view.status} />{/if}
        {#if view.impact !== null}<ReachedMark impact={view.impact} />{/if}
      </div>
    {/if}

    <dl>
      <dt>Kind</dt>
      <dd>{KIND_WORDS[view.kind]}</dd>
      {#if view.kind === "internal_service"}
        <dt>Address</dt>
        <dd class={view.address === null ? "none" : "mono"}>
          {view.address ?? "unknown"}
        </dd>
      {/if}
      {#if !pending && !unknownHere}
        <dt>What was reached</dt>
        <dd>
          {#if view.reached.length === 0}
            <span class="none">Nothing yet</span>
          {:else}
            <ul class="places">
              {#each places as each, index (index)}<li class="mono">
                  {each}
                </li>{/each}
            </ul>
            {#if view.reached.length > FIRST && !all}
              <button type="button" class="text" onclick={() => (all = true)}
                >Show all {view.reached.length}</button
              >
            {/if}
          {/if}
        </dd>
      {/if}
    </dl>

    <section aria-label="Ways in">
      <h3>Ways in <span class="count">{view.waysIn.length}</span></h3>
      {#each view.waysIn as way (way.relationshipId)}
        <article class="way" data-way={way.relationshipId}>
          <header>
            <span class="from">
              {#if "path" in way.from}
                {@render nodeLink(way.from.path)}
              {:else}
                {@const front = reached.byId.get(way.from.contextId)}
                {#if front !== undefined}{@render thingLink(front)}{/if}
              {/if}
            </span>
            {#if !pending && way.status !== null}
              <ReachedMark status={way.status} />
            {:else if !pending && !unknownHere}
              <span class="quiet">{OTHER_GOAL}</span>
            {/if}
          </header>
          {#if !pending}
            {#each way.observations as seen (seen.observationId)}
              {@const key = keyOf(way, seen)}
              {@const draft = drafts.get(key)}
              {@const gone = seen.withdrawn !== null || seen.dismissed !== null}
              <div class="seen" data-seen={key}>
                <div class="seen-head">
                  <a
                    class="seq"
                    href={observationHref(seen.observationId)}
                    onclick={(event) =>
                      onobservation(seen.observationId, event)}
                    >#{seen.sequence}</a
                  >
                  <span class={["shows", { gone }]}
                    >{SHOWS_WORDS[seen.shows]}</span
                  >
                  {#if seen.waiting}<span class="pill">waiting for a check</span
                    >{/if}
                  <span class="grow"></span>
                  <span class="quiet"
                    >{agoText(seen.recordedAt, now).replace(/ ago$/u, "")}</span
                  >
                </div>
                <p class={["claim", { gone }]}>{seen.claim}</p>
                {#if wholeTarget && seen.goalTitle !== null}
                  <p class="quiet goal">{seen.goalTitle}</p>
                {/if}
                {#if seen.withdrawn !== null}
                  <p class="quiet">
                    <b>Withdrawn</b> · by you, {agoText(
                      seen.withdrawn.at,
                      now,
                    )}: “{seen.withdrawn.reason}”
                  </p>
                {:else if seen.dismissed !== null}
                  <p class="quiet">
                    <b>Dismissed</b>{by(
                      seen.dismissed.decidedBy,
                    )}{#if seen.dismissed.reason !== null}: “{seen.dismissed
                        .reason}”{/if}
                  </p>
                {/if}
                {#if draft !== undefined}
                  <!-- Open stays open: taken back elsewhere meanwhile, the server says so. -->
                  <form
                    onsubmit={(event) => {
                      event.preventDefault();
                      void withdraw(way, seen);
                    }}
                  >
                    <label for={`why-${key}`}
                      >Why does it no longer count here?</label
                    >
                    <textarea
                      id={`why-${key}`}
                      rows="3"
                      value={draft.text}
                      readonly={draft.busy}
                      aria-invalid={draft.refusal !== ""}
                      oninput={(event) =>
                        drafts.set(key, {
                          ...draft,
                          text: event.currentTarget.value,
                        })}
                      onkeydown={(event) => {
                        if (event.key !== "Escape") return;
                        event.preventDefault();
                        cancel(key);
                      }}></textarea>
                    {#if draft.refusal !== ""}
                      <p class="refusal" role="alert">
                        <IconWarning
                          width="13"
                          height="13"
                          aria-hidden="true"
                        />{draft.refusal}
                      </p>
                    {/if}
                    <p class="quiet">
                      The observation itself stays. Only its part in this
                      connection is taken back.
                    </p>
                    <div class="buttons">
                      <Button
                        size="sm"
                        type="submit"
                        loading={draft.busy}
                        disabled={draft.text.trim() === ""}>Withdraw</Button
                      >
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={draft.busy}
                        onclick={() => cancel(key)}>Cancel</Button
                      >
                    </div>
                  </form>
                {:else if !gone}
                  <button
                    type="button"
                    class="text withdraw"
                    aria-label={`Withdraw #${String(seen.sequence)}…`}
                    onclick={() => openForm(key)}>Withdraw…</button
                  >
                {/if}
              </div>
            {/each}
          {/if}
        </article>
      {/each}
    </section>

    <AgentsMay
      {thing}
      front={fronts.at(-1)}
      {target}
      {targetId}
      {now}
      {onoption}
      {onplace}
    />
  </div>
</aside>

<style>
  /* The node sheet's shell (`SurfaceSheet.svelte`); this one's body scrolls as a whole. */
  .sheet {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    width: 480px;
    max-width: 100%;
    overflow: hidden;
    background: var(--bg-base);
    box-shadow: var(--shadow-sheet);
    animation: slide-in var(--dur-panel) var(--ease-panel);
  }
  @media (max-width: 999px) {
    .sheet {
      max-width: 92%;
    }
  }
  @keyframes slide-in {
    from {
      transform: translateX(100%);
    }
  }
  .inner {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 16px;
    min-height: 0;
    padding: 16px 18px;
    overflow-y: auto;
    overscroll-behavior: contain;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .inner > :global(*) {
    flex: none;
  }
  p,
  h2,
  h3,
  dl,
  dd {
    margin: 0;
  }
  a {
    color: inherit;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  a:focus-visible,
  .close:focus-visible,
  .text:focus-visible,
  textarea:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .mono {
    font: 400 12px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  .quiet,
  .none {
    color: var(--text-muted);
    font-size: 12px;
    line-height: 18px;
    overflow-wrap: anywhere;
  }
  .none {
    font-size: 13px;
  }
  .crumbs {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 7px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .crumbs a {
    min-width: 0;
  }
  .sep {
    color: var(--text-faint);
  }
  .here {
    color: var(--text-muted);
  }
  .title-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
  }
  /* A long name wraps: what stands beside it stays on its first line. */
  .title-row > :global(svg) {
    margin-top: 5px;
  }
  .title-row > .scope {
    margin-top: 2px;
  }
  .title-row > :global(button) {
    margin-top: -2px;
  }
  h2 {
    min-width: 0;
    font: 600 16px/22px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .grow {
    flex: 1;
  }
  .title-row :global(.copy) {
    flex: none;
    width: 26px;
    height: 26px;
  }
  .close {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .close:hover {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  /* The rows' two decided shapes: filled is in scope, outlined excluded. */
  .scope {
    flex: none;
    height: 18px;
    padding: 0 6px;
    border: 1px solid var(--border-strong);
    border-radius: 9px;
    font: 500 10px/16px var(--font-sans);
    white-space: nowrap;
  }
  .scope.in {
    border-color: var(--text-muted);
    background: var(--text-muted);
    color: var(--bg-base);
  }
  .state {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 20px;
  }
  dl {
    display: grid;
    grid-template-columns: 118px minmax(0, 1fr);
    gap: 2px 12px;
  }
  dt {
    color: var(--text-muted);
    font: 400 12px/20px var(--font-sans);
  }
  dd {
    min-width: 0;
  }
  .places {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  h3 {
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .count {
    margin-left: 4px;
    font: 500 11px/16px var(--font-mono);
  }
  .way {
    padding: 0 12px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
  }
  .way header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 0 8px;
  }
  .way header > :global(:last-child) {
    flex: none;
  }
  .way header > .from {
    flex: 0 1 auto;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .from .mono {
    font-size: 13px;
  }
  .seen {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 4px;
    padding: 10px 0 12px;
    border-top: 1px solid var(--border-muted);
  }
  .seen-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .seq {
    font: 600 12px/18px var(--font-mono);
  }
  .shows {
    font: 500 12px/18px var(--font-sans);
    white-space: nowrap;
  }
  .claim {
    overflow-wrap: anywhere;
  }
  .gone {
    color: var(--text-muted);
    text-decoration: line-through;
  }
  .seen b {
    color: var(--text-base);
    font-weight: 600;
  }
  .pill {
    overflow: hidden;
    min-width: 0;
    padding: 0 7px;
    border: 1px dashed var(--border-strong);
    border-radius: 9px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .text {
    align-self: flex-start;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: none;
    color: var(--text-muted);
    font: 500 12px/18px var(--font-sans);
    cursor: pointer;
  }
  .text:hover {
    color: var(--text-base);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  form {
    scroll-margin: 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 4px;
  }
  label {
    font: 500 13px/18px var(--font-sans);
  }
  textarea {
    box-sizing: border-box;
    width: 100%;
    padding: 8px 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    resize: vertical;
  }
  textarea[aria-invalid="true"] {
    border-color: var(--state-border-danger);
  }
  .refusal {
    display: flex;
    gap: 7px;
    color: var(--state-fg-danger);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .refusal :global(svg) {
    flex: none;
    margin-top: 3px;
  }
  .buttons {
    display: flex;
    gap: 8px;
  }
</style>
