<script lang="ts">
  /**
   * The two marks of what was reached through a host (round contexts3, A24): its status is a
   * circle — how sure it is that this exists — and its impact a triangle — whether harm was
   * shown. The words always stand beside the shape, and only a demonstrated impact has a
   * colour. `short` is the narrow row's "Impact", whose title has the whole of it.
   */
  import type { SurfaceContextView } from "@bit/contracts";

  import { IMPACT_WORDS, STATUS_WORDS } from "../surfaceReached";

  type Props =
    | { status: NonNullable<SurfaceContextView["status"]>; impact?: never }
    | {
        impact: NonNullable<SurfaceContextView["impact"]>;
        status?: never;
        short?: boolean;
      };
  let props: Props = $props();

  let short = $derived("short" in props && props.short === true);
  let words = $derived(
    props.status !== undefined
      ? STATUS_WORDS[props.status]
      : IMPACT_WORDS[props.impact],
  );
  let shape = $derived(
    props.status !== undefined ? props.status : `impact ${props.impact}`,
  );
</script>

<span
  class={[
    "mark",
    (shape === "observed" || shape.endsWith("disputed")) && "strong",
    shape === "impact demonstrated" && "shown",
  ]}
  data-mark={shape}
  title={words}
>
  <svg
    width="14"
    height="14"
    viewBox="0 0 14 14"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    aria-hidden="true"
  >
    {#if shape === "observed"}
      <circle cx="7" cy="7" r="5.8" fill="currentColor" stroke="none" />
    {:else if shape === "disputed"}
      <circle cx="7" cy="7" r="5.2" />
      <path
        d="M7 1.8a5.2 5.2 0 0 0 0 10.4z"
        fill="currentColor"
        stroke="none"
      />
    {:else if shape === "suspected"}
      <circle cx="7" cy="7" r="5.2" stroke-dasharray="2.4 1.68" />
    {:else if shape === "not reached"}
      <circle cx="7" cy="7" r="5.2" />
      <path d="M3.5 10.5l7-7" />
    {:else if shape === "unproven"}
      <path
        d="M4.8 1.9L2.2 4.5l2.6 2.6M2.4 4.5h5.9a3.2 3.2 0 0 1 0 6.9H5"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    {:else if shape === "impact demonstrated"}
      <path d="M7 1.4l6 11H1z" fill="currentColor" stroke="none" />
    {:else if shape === "impact disputed"}
      <path d="M7 2.4l5.1 9.3H1.9z" stroke-linejoin="round" />
      <path d="M7 2.4v9.3H1.9z" fill="currentColor" stroke="none" />
    {:else}
      <path
        d="M7 2.4l5.1 9.3H1.9z"
        stroke-dasharray="2.3 1.7"
        stroke-linejoin="round"
      />
    {/if}
  </svg>
  <span class="words">{short ? "Impact" : words}</span>
</span>

<style>
  .mark {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    color: var(--text-muted);
    font: 500 12px/18px var(--font-sans);
    white-space: nowrap;
  }
  .strong {
    color: var(--text-base);
  }
  .shown {
    color: var(--state-fg-danger);
  }
  svg {
    flex: none;
  }
  .words {
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
