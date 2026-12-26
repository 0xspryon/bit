<script lang="ts">
  /**
   * What agents may do with one service or a host's files (round contexts4, A24 R9): follow
   * the target, or an option of its own, and in words what holds now.
   *
   * A pick is sent at once and the running workers it concerns are told, so the arrow keys
   * only move between the choices; Space or a press picks. **What is chosen here is what the
   * server holds**: the picked one stands while its answer is out, and a refusal is said
   * under it.
   *
   * What goes beyond the service in front is locked. The server refuses it too; an option
   * set before the limit came is kept, shown, and holds again once the limit goes.
   */
  import {
    SERVICE_OPTIONS,
    SERVICE_OPTION_LABELS,
    SERVICE_OPTION_SENTENCES,
    isBeyond,
    type ServiceOption,
    type TargetOptionView,
  } from "@bit/contracts";

  import { IconCheck, IconLock, IconWarning } from "../icons";
  import { pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import { moveInRadios } from "../radioKeys";
  import { heldLabel, type ReachedThing } from "../surfaceReached";
  import { PICK_UNKNOWN } from "../targetOption.svelte";
  import OptionSetLine from "./OptionSetLine.svelte";
  import RadioDot from "./RadioDot.svelte";

  /** Times it was set, before "Show all". */
  const FIRST = 3;

  let {
    thing,
    front,
    target,
    targetId,
    now,
    onoption,
    onplace,
  }: {
    thing: ReachedThing;
    /** The service it is reached through; undefined behind a host. */
    front: ReachedThing | undefined;
    target: TargetOptionView;
    targetId: string;
    now: number;
    /** Resolves to why it was not set, or undefined once it is and has been read again. */
    onoption: (option: ServiceOption | null) => Promise<string | undefined>;
    onplace: (place: Place) => void;
  } = $props();

  const permission = $derived(thing.view.permission);
  /** Excluded by the target's scope: nothing here changes that. */
  const off = $derived(permission.because === "scope_out");
  const frontHolds = $derived(front?.view.permission.holds ?? null);
  const locked = (option: ServiceOption): boolean =>
    off || isBeyond(option, frontHolds);
  const limited = $derived(
    !off &&
      frontHolds !== null &&
      SERVICE_OPTIONS.some((option) => isBeyond(option, frontHolds)),
  );

  /** The choice whose answer is out. */
  let choosing = $state<{ readonly option: ServiceOption | null } | undefined>(
    undefined,
  );
  let refused = $state.raw<
    { readonly text: string; readonly read: ReachedThing } | undefined
  >(undefined);
  /** That no answer came says nothing once it was read again. */
  const refusal = $derived(
    refused === undefined ||
      (refused.text === PICK_UNKNOWN && refused.read !== thing)
      ? ""
      : refused.text,
  );
  const chosen = $derived(
    choosing === undefined ? permission.own : choosing.option,
  );
  const pick = async (option: ServiceOption | null): Promise<void> => {
    if (
      choosing !== undefined ||
      option === permission.own ||
      (option === null ? off : locked(option))
    )
      return;
    choosing = { option };
    refused = undefined;
    const text = await onoption(option);
    choosing = undefined;
    refused = text === undefined ? undefined : { text, read: thing };
  };

  let all = $state(false);
  const history = $derived(
    all ? permission.history : permission.history.slice(0, FIRST),
  );
  const scopePlace = $derived<Place>({ kind: "scope", targetId });
</script>

<section aria-labelledby="agents-may">
  <h3 id="agents-may">Agents may</h3>
  <div
    class="choices"
    role="radiogroup"
    aria-labelledby="agents-may"
    aria-describedby="agents-may-now"
    tabindex="-1"
    onkeydown={moveInRadios}
  >
    <button
      type="button"
      role="radio"
      class="follow"
      aria-checked={chosen === null}
      aria-disabled={off}
      tabindex={chosen === null ? 0 : -1}
      onclick={() => void pick(null)}
    >
      <RadioDot on={chosen === null} {off} />
      {thing.scope === "in"
        ? "Follows the target’s scope (In scope)"
        : `Follows the target (${SERVICE_OPTION_LABELS[target.option]})`}
    </button>
    <p class="or">or its own option:</p>
    <div class="own">
      {#each SERVICE_OPTIONS as option (option)}
        <button
          type="button"
          role="radio"
          class="segment"
          aria-checked={chosen === option}
          aria-disabled={locked(option)}
          tabindex={chosen === option ? 0 : -1}
          onclick={() => void pick(option)}
        >
          {#if locked(option)}<IconLock
              width="13"
              height="13"
              aria-hidden="true"
            />{:else if chosen === option}<IconCheck
              width="12"
              height="12"
              aria-hidden="true"
            />{/if}
          {SERVICE_OPTION_LABELS[option]}
        </button>
      {/each}
    </div>
  </div>

  {#if refusal !== ""}
    <p class="refusal" role="alert">
      <IconWarning width="13" height="13" aria-hidden="true" />{refusal}
    </p>
  {/if}

  <div class="now" id="agents-may-now" aria-live="polite">
    {#if off}
      <p>
        Excluded by the target’s scope: its address is out of scope there, and
        that is changed on the <a
          href={pathOf(scopePlace)}
          onclick={(event) => {
            if (!routedInApp(event)) return;
            event.preventDefault();
            onplace(scopePlace);
          }}>Scope page</a
        >.{#if permission.own !== null}{" "}Its own option, {SERVICE_OPTION_LABELS[
            permission.own
          ]}, is kept until then.{/if}
      </p>
    {:else if limited && front !== undefined && frontHolds !== null}
      <p>
        Reached through <b>{front.view.name}</b>, which is {heldLabel(
          frontHolds,
        )}.
        {#if frontHolds === "excluded"}Until that changes, this is Excluded too.{:else}It
          can’t be allowed more than that.{/if}
        {#if permission.because === "front" && permission.own !== null}Its own
          option, {SERVICE_OPTION_LABELS[permission.own]}, is kept and applies
          again once that changes.{/if}
      </p>
    {/if}
    <p>
      {permission.holds === "in_scope"
        ? "Its address is in scope: test it like any host in scope, but only through the way in."
        : SERVICE_OPTION_SENTENCES[permission.holds]}
    </p>
  </div>
  <p class="quiet">
    This is an instruction to the agents: bit does not block requests.
  </p>

  {#if history.length > 0}
    <div class="history" role="group" aria-label="When it was set">
      {#each history as set (`${String(set.setAt)}:${String(set.option)}`)}
        <OptionSetLine {set} {targetId} {now} {onplace} />
      {/each}
      {#if permission.history.length > FIRST && !all}
        <button type="button" class="text" onclick={() => (all = true)}
          >Show all {permission.history.length}</button
        >
      {/if}
    </div>
  {/if}
</section>

<style>
  section,
  .choices,
  .now,
  .history {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  h3,
  p {
    margin: 0;
  }
  p {
    overflow-wrap: anywhere;
  }
  h3 {
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  button {
    cursor: pointer;
  }
  button:focus-visible,
  a:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .follow {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 9px;
    min-height: 28px;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: none;
    color: var(--text-base);
    font: 500 13px/20px var(--font-sans);
    text-align: left;
  }
  .or,
  .quiet {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .own {
    display: flex;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
  }
  .segment {
    display: inline-flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-width: 0;
    min-height: 32px;
    padding: 0 6px;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .segment + .segment {
    border-left: 1px solid var(--border-strong);
  }
  .segment:first-child {
    border-radius: 5px 0 0 5px;
  }
  .segment:last-child {
    border-radius: 0 5px 5px 0;
  }
  .segment:hover:not([aria-disabled="true"]) {
    background: var(--overlay-hover);
  }
  .segment[aria-checked="true"] {
    background: var(--bg-layer-03);
  }
  button[aria-disabled="true"] {
    color: var(--text-muted);
    cursor: default;
  }
  b {
    font-weight: 600;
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
  .refusal {
    display: flex;
    gap: 7px;
    color: var(--state-fg-danger);
    font: 400 12px/18px var(--font-sans);
  }
  .refusal :global(svg) {
    flex: none;
    margin-top: 3px;
  }
  .history {
    margin-top: 4px;
    padding-top: 12px;
    border-top: 1px solid var(--border-muted);
  }
  .text {
    align-self: flex-start;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: none;
    color: var(--text-muted);
    font: 500 12px/18px var(--font-sans);
  }
  .text:hover {
    color: var(--text-base);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
