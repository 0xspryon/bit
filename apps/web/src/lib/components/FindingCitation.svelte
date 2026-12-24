<script lang="ts">
  /**
   * A cited request's id that has a proof (A14 P1): under the pointer or the focus its proof
   * row is lit, and a click opens the proof and goes to it. It never closes one: the click
   * says "show me", so it does the same whether the proof was open or not. A proof that is
   * not on disk is gone to and not opened.
   */
  import type { FindingProofFileView } from "@bit/contracts";

  import type { FindingsState } from "../findings.svelte";
  import { proofRowId } from "../findingsText";
  import { routedInApp } from "../placeLink";

  let {
    findings,
    file,
    text,
  }: {
    findings: FindingsState;
    file: FindingProofFileView;
    text: string;
  } = $props();

  const lit = $derived(
    findings.citedLit === text || findings.proofOpen === file.name,
  );
  const light = () => (findings.citedLit = text);
  const unlight = () => {
    if (findings.citedLit === text) findings.citedLit = "";
  };
  const show = async () => {
    if (file.present) await findings.openProof(file.name);
    document
      .getElementById(proofRowId(file.name))
      ?.scrollIntoView({ block: "nearest" });
  };
</script>

<a
  class={{ lit }}
  href={`#${encodeURIComponent(proofRowId(file.name))}`}
  data-cite={text}
  title={file.present ? "Open its proof" : "Go to its proof, missing on disk"}
  onmouseenter={light}
  onmouseleave={unlight}
  onfocus={light}
  onblur={unlight}
  onclick={(event) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void show();
  }}>{text}</a
>

<style>
  a {
    color: var(--text-base);
    font-family: var(--font-mono);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  .lit {
    padding: 0 2px;
    border-radius: 3px;
    background: var(--bg-layer-03);
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }
</style>
