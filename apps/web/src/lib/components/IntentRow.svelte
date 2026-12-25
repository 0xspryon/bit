<script lang="ts">
  /**
   * One intent's row in the grouped Intents table (round intentgroups, A22): what it asks, cut
   * to two lines, with today's second line under it; its status — or what waits for the
   * operator — with the decision buttons under the status they change; its attempts; the ⋯
   * menu. Unfolded, the row shows the whole question and its details follow.
   *
   * A row the operator just approved or declined (`decided`) is one quiet line of the height it
   * had, so that nothing slides under the pointer, until they act on another row.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import {
    anchorShort,
    intentKindChip,
    intentKindStatusLabel,
    intentNotConfirmed,
    sideQuestMark,
  } from "../goalFormat";
  import {
    IconAngleRight,
    IconCheck,
    IconClose,
    IconEllipsisH,
    IconWarning,
  } from "../icons";
  import { intentGroupOf, needsWords } from "../intentGroups";
  import {
    intentActs,
    intentButtons,
    intentPlace,
    type RowActionId,
  } from "../intentActs.svelte";
  import { placeWords } from "../intentText";
  import { matchParts, questionParts } from "../questionText";
  import Button from "./Button.svelte";
  import IntentActionIcon from "./IntentActionIcon.svelte";
  import IntentAsides from "./IntentAsides.svelte";
  import IntentDetails from "./IntentDetails.svelte";
  import IntentStatusMark from "./IntentStatusMark.svelte";
  import MenuButton from "./MenuButton.svelte";
  import OpenAsPage from "./OpenAsPage.svelte";
  import QuestionRest from "./QuestionRest.svelte";
  import When from "./When.svelte";
  import type { IntentAction } from "../goalFormat";

  let {
    app,
    intent,
    decided,
    dimensionWords,
    dimensionAbout,
    onact,
  }: {
    app: App;
    intent: IntentView;
    /** Just decided here: the height its row had. */
    decided?: { readonly height: number } | undefined;
    dimensionWords: (address: string) => string;
    dimensionAbout: (address: string) => string | undefined;
    onact: (
      intent: IntentView,
      action: RowActionId,
      subjectId?: string,
    ) => void;
  } = $props();

  let open = $derived(app.intentExpanded === intent.intentId);
  let question = $derived(questionParts(intent.question));
  let acts = $derived(intentActs(app, intent));
  let buttons = $derived(
    decided === undefined ? intentButtons(app, intent, acts) : [],
  );
  /** A button on the row is not in its menu too. */
  let menu = $derived(
    acts.filter((act) => !buttons.some((button) => button.id === act.id)),
  );
  /** What waits, where the status does not say it: "Triage pending". */
  let waits = $derived(needsWords(intent)[0]?.label);
  let refusals = $derived(
    [
      ...(app.intentMoveDetailId === intent.intentId
        ? [app.intentMoveDetail]
        : []),
      // The unfolded card says its own.
      ...(open
        ? []
        : (intent.needsYou ?? []).flatMap((need) => [
            app.triage.refusals[need.subjectId] ?? "",
            app.reports.refusals[need.subjectId] ?? "",
          ])),
    ].filter((words) => words !== ""),
  );
</script>

{#snippet matched(text: string)}
  {#each matchParts(text, app.intentSearch) as part, index (index)}{#if part.match}<mark
        >{part.text}</mark
      >{:else}{part.text}{/if}{/each}
{/snippet}

<!-- The roles are spelled out for {@link IntentList}'s reason: a grid is no table. -->
<!-- svelte-ignore a11y_no_redundant_roles -->
<tr
  role="row"
  class={[
    "row",
    {
      open,
      aimed: app.runIntentId === intent.intentId,
      decided: decided !== undefined,
      "with-buttons": buttons.length > 0,
    },
  ]}
  data-intent={intent.intentId}
  data-group={intentGroupOf(intent)}
  style:height={decided === undefined
    ? undefined
    : `${String(decided.height)}px`}
>
  <td role="cell" class="intent">
    <button
      type="button"
      class="expand"
      aria-expanded={open}
      aria-controls="intent-details-{intent.intentId}"
      onclick={() => (app.intentExpanded = open ? "" : intent.intentId)}
    >
      <span class="chevron" aria-hidden="true"
        ><IconAngleRight width="11" height="11" /></span
      >
      <span class="text">
        <span class="question mono" title={open ? undefined : question.headline}
          >{@render matched(question.headline)}</span
        >
        {#if decided === undefined || open}
          <span class="anchor">
            <!-- Two parts side by side (ST2 review 1, L4): what the line says of
                 the intent, cut by an ellipsis where it does not fit, and the
                 first node it names in a slot of its own that the cut never
                 takes. As the last words of one cut line it was never visible at
                 768 px. -->
            <span class="anchor-words">
              <!-- Its kind at a glance (findings loop F5, A9b K1): a word chip on
                   the second line; an exploration intent, the default, has none. -->
              {#if intentKindChip(intent) !== undefined}<span
                  class="kind-chip"
                  data-kind={intent.kind}>{intentKindChip(intent)}</span
                >{" "}{/if}<!-- A side-quest (findings loop F8b): "by the planner ·
                 side-quest", its why on hover. -->{#if sideQuestMark(intent) !== undefined}<span
                  class="kind-chip side-quest-chip"
                  data-side-quest
                  title={`Proposed by the planner as outside this goal's objective: ${sideQuestMark(intent)?.why ?? ""}`}
                  >side-quest</span
                >{" "}{/if}<!-- A lead a finding intent took up comes first: at tablet
                 width the line is cut, and this must not be what is lost. -->{#if (intent.usedBy ?? []).length > 0}<span
                  class="used-by mono"
                  data-used-by
                  title={`A finding intent builds on it: ${(intent.usedBy ?? []).join(", ")}`}
                  >→ {(intent.usedBy ?? []).length === 1
                    ? "1 finding intent"
                    : `${String((intent.usedBy ?? []).length)} finding intents`}</span
                >{" · "}{/if}{#if intent.kind === "finding"}built on {(
                  intent.linkedIntents ?? []
                ).length === 1
                  ? "1 intent"
                  : `${String((intent.linkedIntents ?? []).length)} intents`}{:else if intent.kind === "fact_check" && intent.statement !== undefined}<span
                  title={intent.statement}>{intent.statement}</span
                >{:else if intent.anchoredTo.length === 0}top-level direction{:else}<span
                  class="mono"
                  title={intent.anchoredTo.join(", ")}
                  >{[...new Set(intent.anchoredTo.map(anchorShort))].join(
                    ", ",
                  )}</span
                >{/if}{#if intent.addressesDimension !== null}{@const about =
                  dimensionAbout(intent.addressesDimension)}{" · "}<span
                  class="dimension"
                  title={intent.addressesDimension}
                  >{dimensionWords(intent.addressesDimension)}</span
                >{#if about !== undefined}{" · about "}<span
                    class="dimension-about mono"
                    title={about}>{about}</span
                  >{/if}{/if}</span
            >{#if intent.nodes.length > 0}<span
                class="anchor-node mono"
                data-intent-nodes
                title={intent.nodes.join("\n")}
                ><span class="node-first"
                  >{@render matched(intent.nodes[0] ?? "")}</span
                >{#if intent.nodes.length > 1}<span class="node-more"
                    >{` +${String(intent.nodes.length - 1)}`}</span
                  >{/if}</span
              >{/if}
          </span>
        {/if}
      </span>
    </button>
    {#if open && question.rest !== ""}
      <div class="question-rest"><QuestionRest rest={question.rest} /></div>
    {/if}
  </td>
  <td role="cell" class="status-cell">
    <div class="status-part">
      {#if decided !== undefined}
        <span class="decision" data-decided>
          {#if intent.status === "rejected"}
            <IconClose width="10" height="10" aria-hidden="true" /> Declined
          {:else}
            <IconCheck width="11" height="11" aria-hidden="true" /> Approved
          {/if}
        </span>
        <span class="by">by you · <When at={intent.statusChangedAt} /></span>
      {:else}
        {#if waits !== undefined}
          <span class="waits" data-waits
            ><IconWarning
              width="11"
              height="11"
              aria-hidden="true"
            />{waits}</span
          >
        {:else}
          <!-- In its kind's own words (findings loop F5, A9b K4): a finding intent that did
               not confirm is "Not confirmed" with ∅, never "Negative". A place in line is
               the status of one that has it (round intentorder). -->
          <span
            data-place={intent.status === "open" ? intent.runsNext : undefined}
            ><IntentStatusMark
              status={intent.status}
              words={intent.status === "open" && intent.runsNext !== undefined
                ? placeWords(intent.runsNext)
                : intentKindStatusLabel(intent)}
              notConfirmed={intentNotConfirmed(intent)}
              parked={intent.parked !== undefined}
            /></span
          >
        {/if}
        <IntentAsides {app} {intent} />
      {/if}
    </div>
    {#if buttons.length > 0}
      <div class="row-buttons">
        {#each buttons as button (button.id)}
          <Button
            variant={button.id === "reject" ? "outline" : "neutral"}
            size="sm"
            ariaLabel={`${button.label}: ${question.headline}`}
            loading={button.busy}
            disabled={button.disabled}
            onclick={() => {
              onact(intent, button.id, button.subjectId);
            }}>{button.label}</Button
          >
        {/each}
      </div>
    {/if}
  </td>
  <td role="cell" class="num">{intent.attempts}</td>
  <td role="cell" class="actions-cell">
    <div class="cell-actions">
      <OpenAsPage {app} place={intentPlace(app, intent.intentId)} />
      {#if menu.length > 0}
        <MenuButton
          label="Intent actions"
          title={`Intent actions: ${question.headline}`}
          triggerClass="row-menu"
          align="end"
          width={240}
          items={menu}
          onpick={(id) => {
            onact(intent, id as IntentAction);
          }}
        >
          {#snippet trigger()}
            <IconEllipsisH width="15" height="15" />
          {/snippet}
          {#snippet icon(item)}
            <IntentActionIcon action={item.id as IntentAction} />
          {/snippet}
        </MenuButton>
      {/if}
    </div>
  </td>
</tr>
{#if refusals.length > 0}
  <!-- svelte-ignore a11y_no_redundant_roles -->
  <tr role="row" class="wide" data-intent-part={intent.intentId}>
    <td role="cell" colspan="4">
      {#each refusals as words (words)}
        <p class="error" role="alert">{words}</p>
      {/each}
    </td>
  </tr>
{/if}
{#if open}
  <!-- svelte-ignore a11y_no_redundant_roles -->
  <tr role="row" class="wide details-row" data-intent-part={intent.intentId}>
    <td role="cell" colspan="4">
      <IntentDetails {app} {intent} id="intent-details-{intent.intentId}" />
    </td>
  </tr>
{/if}

<style>
  .mono {
    font-family: var(--font-mono);
  }
  mark {
    border-radius: 2px;
    background: var(--state-bg-warning);
    color: inherit;
  }
  td {
    padding: 0;
    border-bottom: 1px solid var(--border-muted);
    vertical-align: top;
  }
  /* Scrolled to, a row stops under the sticky header row rather than behind it. */
  tr.row {
    scroll-margin-top: 33px;
  }
  tr.row:hover > td,
  tr.row.open > td {
    background: var(--overlay-hover);
  }
  tr.row.open > td {
    border-bottom-color: transparent;
  }
  tr.row.aimed > td:first-child {
    box-shadow: inset 3px 0 0 var(--border-focus);
  }
  .expand {
    display: flex;
    gap: 8px;
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    padding: 10px 12px 11px;
    border: 0;
    background: none;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .expand:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
    border-radius: 4px;
  }
  .chevron {
    display: inline-flex;
    flex: none;
    align-self: flex-start;
    margin-top: 4px;
    color: var(--icon-faint);
    transition: transform 120ms ease;
  }
  .expand[aria-expanded="true"] .chevron {
    transform: rotate(90deg);
  }
  /* A container, so the second line can tell a narrow column from a wide one (L4). */
  .text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    container-type: inline-size;
  }
  .question {
    display: -webkit-box;
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/19px var(--font-mono);
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .open .question {
    display: block;
  }
  .question-rest {
    padding: 0 12px 14px 31px;
  }
  .anchor {
    display: flex;
    align-items: baseline;
    min-width: 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  /* What is said of the intent gives way first: it shrinks to nothing before the node does. */
  .anchor-words {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* The first node it names (ST2 review 1, L4): at most two thirds of the line, never
     shrunk away, and its "+N" outside the path's own ellipsis. */
  .anchor-node {
    display: flex;
    flex: 0 0 auto;
    max-width: 66%;
    min-width: 0;
  }
  .anchor-node::before {
    flex: none;
    margin: 0 0.45em;
    content: "·";
  }
  .node-first {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .node-more {
    flex: none;
    white-space: pre;
  }
  /*
   * A narrow column holds no path beside the words. There the node takes lines of its own
   * under them and wraps, up to three, so a first path of some thirty-five characters is
   * whole on screen without a hover, and the row grows by those lines. A longer one ends in
   * an ellipsis; the unfolded Nodes line has every path in full.
   */
  @container (max-width: 260px) {
    .anchor {
      flex-wrap: wrap;
    }
    .anchor-words {
      flex-basis: 100%;
    }
    .anchor-node {
      display: -webkit-box;
      flex-basis: 100%;
      max-width: 100%;
      overflow: hidden;
      overflow-wrap: anywhere;
      white-space: normal;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      line-clamp: 3;
    }
    .anchor-node::before {
      display: none;
    }
    .node-first,
    .node-more {
      display: inline;
      overflow: visible;
      white-space: normal;
    }
  }
  /* The kind as a word chip on the second line (A9b K1): quiet, and never colour alone. */
  .kind-chip {
    display: inline-block;
    margin-right: 2px;
    padding: 0 5px;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.02em;
    vertical-align: 1px;
  }
  /* A side-quest's chip (findings loop F8b): dashed, as a proposal's status mark is. */
  .side-quest-chip {
    border-style: dashed;
  }
  .used-by {
    color: var(--text-muted);
  }

  .status-cell {
    padding: 11px 12px;
  }
  .status-part > :global(div) {
    padding-left: 18px;
  }
  .waits {
    display: flex;
    align-items: center;
    gap: 7px;
    color: var(--state-fg-warning);
    font: 500 12px/16px var(--font-sans);
  }
  .row-buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 8px;
  }
  .num {
    padding: 11px 12px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
  }
  .actions-cell {
    padding: 4px 8px 4px 12px;
  }
  /* Open as page, then the menu, whose place is kept where a row has none. */
  .cell-actions {
    display: grid;
    grid-template-columns: 26px 30px;
    gap: 6px;
    align-items: center;
    justify-content: end;
  }

  /* Just decided: one quiet line, as tall as the row was. */
  .decided .question {
    -webkit-line-clamp: 1;
    line-clamp: 1;
  }
  .decided .question,
  .decision,
  .by {
    color: var(--text-faint);
  }
  .decision {
    display: flex;
    align-items: center;
    gap: 7px;
    font: 500 12px/16px var(--font-sans);
  }
  .by {
    display: block;
    margin-top: 2px;
    padding-left: 18px;
    font: 400 11px/15px var(--font-sans);
  }

  .wide > td {
    padding: 8px 12px;
  }
  .details-row > td {
    padding: 0;
    background: var(--bg-deep);
  }
  .error {
    margin: 0;
    color: var(--state-fg-danger);
    font: 400 12px/var(--lh-compact) var(--font-sans);
    overflow-wrap: anywhere;
  }
  :global(.row-menu) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 30px;
    height: 30px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: none;
    color: var(--icon-muted);
    cursor: pointer;
  }
  :global(.row-menu:hover),
  :global(.row-menu[aria-expanded="true"]) {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
    color: var(--icon-base);
  }

  /* While a long question is read, its status, buttons and menu stay in view. */
  @media (min-width: 901px) {
    .open .status-cell > .status-part {
      position: sticky;
      top: 44px;
    }
    .open .status-cell > .row-buttons {
      position: sticky;
      top: 100px;
    }
    .open .cell-actions {
      position: sticky;
      top: 37px;
    }
  }
  /*
   * A tablet: the status beside the question, the buttons on their own line under it, the
   * rest of an unfolded question under them at the row's full width.
   */
  @media (max-width: 900px) {
    tr.row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 136px 72px;
      border-bottom: 1px solid var(--border-muted);
    }
    tr.row > td {
      border-bottom: 0;
    }
    tr.row > td,
    tr.row:hover > td,
    tr.row.open > td {
      background: none;
    }
    tr.row:hover,
    tr.row.open {
      background: var(--overlay-hover);
    }
    tr.row.open {
      border-bottom-color: transparent;
    }
    tr.row.aimed > td:first-child {
      box-shadow: none;
    }
    tr.row.aimed {
      box-shadow: inset 3px 0 0 var(--border-focus);
    }
    .num {
      display: none;
    }
    .intent,
    .status-cell {
      display: contents;
    }
    .expand {
      grid-area: 1 / 1;
    }
    .status-part {
      grid-area: 1 / 2;
      padding: 11px 8px;
    }
    .status-part :global(.status) {
      white-space: normal;
    }
    .actions-cell {
      grid-area: 1 / 3;
      padding: 4px 4px 4px 0;
    }
    .question-rest {
      grid-area: 3 / 1 / 4 / 4;
    }
    .row-buttons {
      grid-area: 2 / 1 / 3 / 4;
      margin: 0;
      padding: 0 12px 11px 31px;
    }
    .row-buttons :global(.btn) {
      min-height: 44px;
      padding: 0 16px;
    }
    /* Unfolded, the buttons stay in view while the question is read under them. */
    tr.row.open.with-buttons {
      grid-template-rows: auto 60px auto;
    }
    .open .row-buttons {
      position: sticky;
      z-index: 1;
      top: 0;
      grid-area: 2 / 1 / 4 / 4;
      align-self: start;
      padding-block: 4px 12px;
      background:
        linear-gradient(var(--overlay-hover), var(--overlay-hover)),
        var(--bg-base);
    }
    .wide,
    .wide > td {
      display: block;
    }
  }
</style>
