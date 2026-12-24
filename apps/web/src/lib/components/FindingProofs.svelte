<script lang="ts">
  /**
   * A finding's Proofs (A14 P1, P7): one card, a row for each file its accepted report cited.
   * A row says what the file itself says — `GET /path → 200`, when it is one HTTP exchange
   * (`parseHttpCapture`) — else its name and size, and opens to the request and the response
   * apart, or to the file whole. A folder that is not on disk is said above the rows; they
   * stay, and do not open.
   */
  import {
    parseHttpCapture,
    type FindingProofFileView,
    type FindingProofsView,
  } from "@bit/contracts";

  import type { FindingsState } from "../findings.svelte";
  import {
    proofPath,
    proofRowId,
    proofSize,
    proofsStateNote,
  } from "../findingsText";
  import { IconAngleDown, IconAngleUp, IconFile, IconFolder } from "../icons";
  import CopyButton from "./CopyButton.svelte";
  import FindingSection from "./FindingSection.svelte";

  let {
    findings,
    proofs,
  }: { findings: FindingsState; proofs: FindingProofsView | undefined } =
    $props();

  const note = $derived(
    proofs === undefined ? undefined : proofsStateNote(proofs.state),
  );
  /** The open file's one HTTP exchange, or `undefined` — a cut file's too: it is shown whole. */
  const capture = $derived(
    findings.proof === undefined || findings.proof.truncated
      ? undefined
      : parseHttpCapture(findings.proof.content),
  );
  const PART_LABELS = { request: "Request", response: "Response" } as const;
</script>

{#snippet folder()}
  {#if proofs !== undefined}
    <!-- Cut at its start when it does not fit: the end is what tells two folders apart. -->
    <span class="folder" title={proofs.folder}>
      <IconFolder width="12" height="12" aria-hidden="true" />
      <span class="path" data-part="proofs-folder"
        ><bdi dir="ltr">{proofs.folder}</bdi></span
      >
    </span>
  {/if}
{/snippet}

{#snippet exchange(file: FindingProofFileView)}
  {#if file.exchange !== null}
    {@const { method, path, status } = file.exchange}
    <span class="line" data-part="exchange"
      >{method === null
        ? ""
        : `${method} ${path ?? ""} `}{#if status !== null}<span class="arrow"
          >→</span
        >{` ${String(status)}`}{/if}</span
    >
  {/if}
{/snippet}

{#snippet opened(file: FindingProofFileView, folderPath: string)}
  {@const shown =
    findings.proof?.name === file.name ? findings.proof : undefined}
  <div class="open">
    {#if shown !== undefined}
      {@const parts = capture?.parts ?? [
        { kind: "file" as const, text: shown.content },
      ]}
      {@const copyAt = parts.findIndex((each) => each.kind !== "text")}
      {#each parts as part, index (index)}
        {#if part.kind === "text"}
          <p class="around" data-part="proof-around">{part.text}</p>
        {:else}
          <div class={["label-row", index === copyAt && "with-copy"]}>
            <span class="label"
              >{part.kind === "file" ? "File" : PART_LABELS[part.kind]}</span
            >
            {#if index === copyAt}
              <!-- The file as it is on disk, not the pieces it is shown in. -->
              <CopyButton
                text={shown.content}
                label="Copy {file.name} as captured"
                words="Copy raw"
              />
            {/if}
          </div>
          <pre data-part="proof-text" data-kind={part.kind}>{part.text}</pre>
        {/if}
      {/each}
      {#if shown.truncated}
        <p class="note" data-part="proof-cut">
          Cut at {proofSize(shown.shownBytes)} of {proofSize(shown.size)}: the
          whole file is at {folderPath}/{file.name}.
        </p>
      {/if}
      <p class="note">
        Shown as captured, cookies and tokens included: they belong to this
        engagement's test accounts.
      </p>
    {:else if findings.proofDetail !== ""}
      <p class="note" role="alert" data-part="proof-refused">
        {findings.proofDetail}
      </p>
    {:else}
      <p class="note" role="status">Reading…</p>
    {/if}
  </div>
{/snippet}

<FindingSection
  title="Proofs"
  part="proofs"
  count={String(proofs?.files.length ?? 0)}
  end={folder}
>
  {#if proofs === undefined}
    <p class="none">No proofs: this finding was not confirmed by a report.</p>
  {:else}
    {#if note !== undefined}
      <div
        class="state"
        data-part="proofs-state"
        data-state={proofs.state}
        role="status"
      >
        <IconFolder width="14" height="14" aria-hidden="true" />
        <p>
          <strong>{note.lead}</strong>
          <span class="mono">{proofs.folder}</span>
          {note.rest}
        </p>
      </div>
    {/if}
    {#if proofs.files.length > 0}
      <ul>
        {#each proofs.files as file (file.name)}
          {@const open = file.present && findings.proofOpen === file.name}
          <li
            id={proofRowId(file.name)}
            class={[
              "proof",
              (open ||
                (file.requestId !== null &&
                  findings.citedLit === file.requestId)) &&
                "lit",
              !file.present && "absent",
            ]}
            data-proof={file.name}
            data-request={file.requestId ?? ""}
          >
            <button
              type="button"
              class="proof-row"
              disabled={!file.present}
              aria-expanded={file.present ? open : undefined}
              onclick={() => void findings.toggleProof(file.name)}
            >
              <span class="glyph" aria-hidden="true"
                ><IconFile width="14" height="14" /></span
              >
              <span class="what">
                <span class="title">
                  <span class="req"
                    >{file.requestId ??
                      file.name.split("/").at(-1) ??
                      file.name}</span
                  >
                  {@render exchange(file)}
                  {#if !file.present}
                    <span class="missing">Missing on disk</span>
                  {/if}
                </span>
                <span class="where"
                  >{proofPath(proofs.folder, file.name)}{#if file.size !== null}
                    {" "}<span class="size">· {proofSize(file.size)}</span
                    >{/if}</span
                >
              </span>
              {#if file.present}
                <span class="glyph" aria-hidden="true">
                  {#if open}<IconAngleUp
                      width="13"
                      height="13"
                    />{:else}<IconAngleDown width="13" height="13" />{/if}
                </span>
              {/if}
            </button>
            {#if open}{@render opened(file, proofs.folder)}{/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</FindingSection>

<style>
  .folder {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
  }
  .folder :global(svg) {
    flex: none;
    color: var(--icon-faint);
  }
  .path {
    min-width: 0;
    overflow: hidden;
    direction: rtl;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .none {
    margin: 0;
    color: var(--text-faint);
    font: 400 13px/20px var(--font-sans);
  }
  .state {
    display: flex;
    gap: 10px;
    padding: 10px 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-lg);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .state :global(svg) {
    flex: none;
    margin-top: 2px;
    color: var(--icon-muted);
  }
  .state p {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .state strong {
    color: var(--text-base);
    font-weight: 400;
  }
  .mono {
    color: var(--text-base);
    font-family: var(--font-mono);
  }
  ul {
    margin: 0;
    padding: 2px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    list-style: none;
  }
  .proof {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border-bottom: 1px solid var(--border-muted);
    /* A citation that goes to its row leaves it clear of the header. */
    scroll-margin-block: 24px;
  }
  .proof:last-child {
    border-bottom: 0;
  }
  .proof.lit {
    border-bottom-color: transparent;
    border-radius: var(--radius-md);
    background: var(--overlay-hover);
    box-shadow: inset 0 0 0 1px var(--border-strong);
  }
  .proof-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .proof-row:disabled {
    cursor: default;
  }
  .proof-row:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: 4px;
  }
  .glyph {
    display: inline-flex;
    flex: none;
    padding-top: 2px;
    color: var(--icon-muted);
  }
  .what {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 10px;
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  .req {
    font-weight: 500;
  }
  .absent .line {
    color: var(--text-muted);
  }
  .arrow {
    color: var(--text-faint);
  }
  .where {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
    overflow-wrap: anywhere;
  }
  .size {
    white-space: nowrap;
  }
  .missing {
    display: inline-flex;
    align-items: center;
    box-sizing: border-box;
    height: 22px;
    padding: 0 8px;
    border: 1px dashed var(--border-strong);
    border-radius: 11px;
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .open {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    padding: 4px 0 2px 24px;
  }
  .label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 4px;
  }
  .label-row.with-copy {
    padding-top: 0;
  }
  .label {
    color: var(--text-faint);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  /* The design's quiet button: no outline until it is under the pointer. */
  .label-row :global(.copy.worded) {
    height: 30px;
    padding: 0 12px;
    border-color: transparent;
    color: var(--text-muted);
  }
  .label-row :global(.copy.worded:hover) {
    color: var(--text-base);
  }
  pre {
    margin: 0;
    padding: 10px 12px;
    border: 1px solid var(--border-muted);
    border-radius: var(--radius-md);
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 11px/17px var(--font-mono);
    white-space: pre-wrap;
    word-break: break-all;
  }
  .around {
    margin: 0;
    color: var(--text-muted);
    font: 400 11px/17px var(--font-mono);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .note {
    margin: 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
    overflow-wrap: anywhere;
  }
</style>
