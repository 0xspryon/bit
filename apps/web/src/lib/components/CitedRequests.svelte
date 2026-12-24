<script lang="ts">
  /**
   * The requests a record cites, in little room (A19 P3, A20): the ones that say something —
   * whom they identify, why they were not replayed — one per line first; the rest as bare
   * ids grouped by kind, cut after two lines with "Show all N" when they take more.
   *
   * A click on an id copies it, and the id itself says so, since a touch has no hover; the
   * button in the heading copies them all. Ids are shown as the proxy gives them, with no
   * "#": that is an observation's number.
   */
  import type { StoredCitedRequest } from "@bit/contracts";

  import { copyText } from "../clipboard";
  import { IconCheck, IconClose } from "../icons";
  import CopyButton from "./CopyButton.svelte";
  import RecordSection from "./RecordSection.svelte";

  let { requests }: { requests: readonly StoredCitedRequest[] } = $props();

  const speaks = (request: StoredCitedRequest): boolean =>
    request.identifies !== undefined || request.whyNotReplayed !== null;
  let speaking = $derived(requests.filter(speaks));
  /** The rest by kind, each in the order it was cited. */
  let groups = $derived(
    [
      { kind: "sent", title: "Sent" },
      { kind: "referenced", title: "Referenced" },
    ]
      .map((group) => ({
        ...group,
        ids: requests
          .filter((each) => each.kind === group.kind && !speaks(each))
          .map((each) => each.caidoId),
      }))
      .filter((group) => group.ids.length > 0),
  );

  /** How long an id says it was copied. */
  const SAID_FOR_MS = 1500;
  let said = $state<{ readonly id: string; readonly copied: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => clearTimeout(timer));
  const copy = async (id: string): Promise<void> => {
    said = { id, copied: await copyText(id) };
    clearTimeout(timer);
    timer = setTimeout(() => (said = undefined), SAID_FOR_MS);
  };

  /** Two lines of ids. */
  const LINE = 24;
  const CUT = 2 * LINE;
  /** The groups shown whole, by kind. */
  let whole = $state<Record<string, boolean>>({});
  /** The groups that take more than two lines at this width, by kind. */
  let long = $state<Record<string, boolean>>({});

  /**
   * Finds whether a group is longer than its cut, and takes the ids past the cut out of the
   * tab order (hidden in place, so that the measure does not move).
   */
  const measured = (kind: string, open: boolean) => (node: HTMLElement) => {
    const check = (): void => {
      let past = false;
      for (const id of node.children) {
        if (!(id instanceof HTMLElement)) continue;
        const cut = id.offsetTop >= CUT;
        past ||= cut;
        id.style.visibility = cut && !open ? "hidden" : "";
      }
      long[kind] = past;
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    // The ids' own box, uncut: it moves with the page's width and with the font's arrival.
    const observer = new ResizeObserver(check);
    observer.observe(node);
    return () => observer.disconnect();
  };
</script>

{#snippet requestId(id: string)}
  <button
    type="button"
    class="id"
    data-request={id}
    aria-label="Copy request {id}"
    title="Copy {id}"
    onclick={() => void copy(id)}
    >{id}{#if said?.id === id}<span
        class="said"
        data-said={said.copied ? "copied" : "failed"}
        aria-hidden="true"
        >{#if said.copied}<IconCheck width="12" height="12" />{:else}<IconClose
            width="12"
            height="12"
          />{/if}</span
      >{/if}</button
  >
{/snippet}

<RecordSection
  title="Cited requests"
  count={requests.length}
  data-cited-requests
>
  {#snippet end()}
    <CopyButton
      text={requests.map((each) => each.caidoId).join(", ")}
      label="Copy all request ids"
    />
  {/snippet}
  {#if speaking.length > 0}
    <ul class="speaking">
      {#each speaking as request, index (index)}
        <li>
          {@render requestId(request.caidoId)}
          {#if request.identifies !== undefined}
            <span class="tag" data-identifies={request.identifies}
              >identifies {request.identifies}</span
            >
          {/if}
          {#if request.whyNotReplayed === null}
            <span class="kind">{request.kind}</span>
          {:else}
            <span class="why"
              >{request.kind} · not replayed · {request.whyNotReplayed}</span
            >
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#each groups as group (group.kind)}
    {@const open = whole[group.kind] === true}
    <div class="group" data-kind={group.kind}>
      <p>{group.title} · {group.ids.length}</p>
      <div class="cut" style:max-height={open ? null : `${String(CUT)}px`}>
        <div class="ids" {@attach measured(group.kind, open)}>
          {#each group.ids as id, index (index)}{@render requestId(id)}{/each}
        </div>
      </div>
      {#if long[group.kind] === true}
        <button
          type="button"
          class="all"
          aria-expanded={open}
          onclick={() => (whole[group.kind] = !open)}
          >{open
            ? "Show fewer"
            : `Show all ${String(group.ids.length)}`}</button
        >
      {/if}
    </div>
  {/each}
  <span class="visually-hidden" role="status"
    >{said === undefined
      ? ""
      : said.copied
        ? `Copied ${said.id}`
        : `Could not copy ${said.id}`}</span
  >
</RecordSection>

<style>
  .speaking {
    margin: -4px 0 0;
    padding: 0;
    list-style: none;
  }
  .speaking li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0 6px;
    padding: 4px 0;
    border-bottom: 1px solid var(--border-muted);
  }
  .id {
    position: relative;
    max-width: 100%;
    min-height: 24px;
    margin-left: -4px;
    padding: 0 4px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-base);
    font: 400 12px/24px var(--font-mono);
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .speaking .id {
    font-weight: 500;
  }
  .id:hover {
    background: var(--overlay-hover);
  }
  .id:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: -1px;
  }
  /* Over the id, so that nothing beside it moves. */
  .said {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    color: var(--state-fg-success);
  }
  .said[data-said="failed"] {
    color: var(--state-fg-danger);
  }
  .tag {
    flex: none;
    padding: 0 6px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    color: var(--text-base);
    font: 500 10px/16px var(--font-sans);
  }
  .kind {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-mono);
  }
  .why {
    min-width: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .group {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }
  .group p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  /* As far left as an id's own padding, so that the digits stand on the column's edge. */
  .cut {
    width: calc(100% + 4px);
    margin-left: -4px;
    overflow: hidden;
  }
  /* Positioned: the ids' offsets are counted from here. */
  .ids {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    column-gap: 6px;
    padding-left: 4px;
  }
  .all {
    padding: 2px 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .all:hover {
    text-decoration-color: currentColor;
  }
</style>
