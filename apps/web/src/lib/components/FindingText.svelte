<script lang="ts">
  /**
   * An agent's text on the Finding page: code where the text marks it with backticks, and
   * each cited request that has a proof as a link to it ({@link textPieces}). `raw` leaves
   * the backticks as they are: the report is shown as the plain markdown it is.
   *
   * It writes no space of its own, so it is safe inside a `<pre>`.
   */
  import type { FindingProofFileView } from "@bit/contracts";

  import type { FindingsState } from "../findings.svelte";
  import { citedPieces, textPieces, type TextPiece } from "../findingsText";
  import FindingCitation from "./FindingCitation.svelte";

  let {
    findings,
    text,
    proofs,
    ids = [...proofs.keys()],
    raw = false,
  }: {
    findings: FindingsState;
    text: string;
    /** The proof files by the request they show. */
    proofs: ReadonlyMap<string, FindingProofFileView>;
    /** The requests to look for, when the text's own record names them. */
    ids?: readonly string[];
    raw?: boolean;
  } = $props();

  const pieces: readonly TextPiece[] = $derived.by(() => {
    const linked = ids.filter((id) => proofs.has(id));
    return raw ? citedPieces(text, linked) : textPieces(text, linked);
  });
</script>

{#each pieces as piece, index (index)}
  {@const file =
    piece.requestId === undefined ? undefined : proofs.get(piece.requestId)}
  {#if file !== undefined}
    <FindingCitation {findings} {file} text={piece.text} />
  {:else if piece.code === true}
    <code>{piece.text}</code>
  {:else}
    {piece.text}
  {/if}
{/each}

<style>
  code {
    font-family: var(--font-mono);
    font-size: 0.96em;
  }
</style>
