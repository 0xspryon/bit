<script lang="ts">
  /**
   * One item of the Needs you page (round needsyou, A21): what it is about on the left, since
   * when it waits, its goal and its decisions on the right. "Read all" unfolds the whole text
   * in place with the decisions still in view; a decision that needs words or a second look
   * (Decline…, Mark valid, Edit and approve) asks for them in the item.
   *
   * Settled, it is one quiet line as tall as the item was, so nothing slides under the
   * pointer. Words typed into its form and not sent are kept under that line.
   */
  import {
    MAX_CONSTRAINT_RULE_CHARS,
    MAX_CONSTRAINT_WHY_CHARS,
    SPECIFIC_REASON_REFUSAL,
    isSpecificReason,
    type IntentView,
  } from "@bit/contracts";
  import { tick, untrack } from "svelte";

  import type { App } from "../app.svelte";
  import type { Call } from "../client";
  import { approvalNote, duplicateReason } from "../constraintsText";
  import { goalTitle } from "../goalFormat";
  import { IconAngleDown, IconAngleUp, IconCheck } from "../icons";
  import { actOnIntent, intentActs } from "../intentActs.svelte";
  import type { NeedsYouRow } from "../needsYou.svelte";
  import {
    needsYouLink,
    needsYouText,
    reportOf,
    settledWords,
    waitingWords,
  } from "../needsYouText";
  import { applyPlace } from "../place";
  import { namesAttempts } from "../refText";
  import Button from "./Button.svelte";
  import ConstraintRule from "./ConstraintRule.svelte";
  import LinkedText from "./LinkedText.svelte";
  import OpenAsPage from "./OpenAsPage.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import QuestionRest from "./QuestionRest.svelte";
  import When from "./When.svelte";

  let { app, row, now }: { app: App; row: NeedsYouRow; now: number } = $props();

  type FormKind =
    "decline" | "dismiss" | "return" | "reject" | "edit" | "valid" | "accept";
  /** A form of the item: what it asks, and the word its button settles with. */
  interface Form {
    readonly asks: string;
    readonly submit: string;
    readonly note?: string;
  }
  const FORMS: Readonly<Record<FormKind, Form>> = {
    decline: {
      asks: "Why are you declining it?",
      submit: "Decline",
      note: "It closes only this proposal, and the planner reads your reason.",
    },
    dismiss: {
      asks: "Why are you dismissing it?",
      submit: "Dismiss",
      note: "The intent reopens for the next worker, with your reason.",
    },
    return: { asks: "What should the worker fix?", submit: "Return" },
    reject: {
      asks: "Why are you rejecting it?",
      submit: "Reject",
      note: "Rejected, it is given to no agent. The reason goes to the Event log.",
    },
    edit: { asks: "Rule", submit: "Approve with these words" },
    valid: {
      asks: "You are confirming this without the triager.",
      submit: "Mark valid",
    },
    accept: {
      asks: "You are accepting this without the reviewer. The finding is created from the report as the worker wrote it.",
      submit: "Accept",
    },
  };

  /** One decision button: it opens a form, or does its thing at once. */
  interface Choice {
    readonly label: string;
    readonly form?: FormKind;
    readonly run?: () => void;
  }

  const uid = $props.id();
  let needsYou = $derived(app.needsYou);
  let item = $derived(row.item);
  let goal = $derived(
    "goalId" in item && item.goalId !== null
      ? needsYou.goal(item.goalId)
      : undefined,
  );
  /** A constraint is under no goal; the one it was proposed under says where it comes from. */
  let goalName = $derived(
    goal !== undefined
      ? goalTitle(goal)
      : item.kind === "constraint"
        ? (item.constraint.proposer?.goalTitle ?? "")
        : "",
  );
  let text = $derived(needsYouText(item, goal));
  let link = $derived(needsYouLink(item, needsYou.targetId));
  let busy = $derived(needsYou.busy.has(item.key));
  let refusal = $derived(needsYou.refusals[item.key] ?? "");

  /** The goal whose intents a pause's reason needs for its links; "" for none. */
  let refsGoalId = $derived(
    item.kind === "goal_paused" &&
      row.settled === undefined &&
      namesAttempts(item.pause.reason)
      ? item.goalId
      : "",
  );
  let goalIntents = $state.raw<readonly IntentView[] | undefined>();
  // This page has no goal open. Until they are read, or when they cannot be, the ids stay.
  $effect(() => {
    if (refsGoalId === "") return;
    let current = true;
    void untrack(() =>
      app.client.intents(app.serverUrl, needsYou.targetId, refsGoalId),
    ).then((call) => {
      if (current && call._tag === "Ok") goalIntents = call.value.intents;
    });
    return () => {
      current = false;
    };
  });

  let element = $state<HTMLLIElement>();
  let said = $state<HTMLElement>();
  let open = $state(false);
  /** A text is longer than its lines: only then is there anything more to read. */
  let cut = $state(false);
  let form = $state<FormKind | undefined>();
  let typed = $state("");
  /** Edit and approve's second field. */
  let typedWhy = $state("");
  /** The form's own complaint, before anything is sent. */
  let complaint = $state("");
  /** The button the decision was begun with, which focus goes back to. */
  let begunWith = 0;
  /** The height the item had when it was settled. */
  let height = $state<number | undefined>();

  // Before the quiet line is drawn: the item is still in the page as it was.
  $effect.pre(() => {
    if (row.settled === undefined) height = undefined;
    else height ??= element?.offsetHeight;
  });

  $effect(() => {
    void text;
    const node = said;
    if (node === undefined || open || row.settled !== undefined) return;
    const measure = (): void => {
      cut = [...node.querySelectorAll(".clamp")].some(
        (each) => each.scrollHeight > each.clientHeight + 1,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  });

  /** One decision with the server: settled with `words`, or focus back where it was begun. */
  const act = async <A,>(
    words: string | undefined,
    run: (
      url: string,
      targetId: string,
    ) => Promise<Call<A, object & { readonly _tag: string }>>,
  ): Promise<A | undefined> => {
    const taken = await needsYou.act(item, words, run);
    if (taken !== undefined) {
      form = undefined;
      typed = "";
      return taken.value;
    }
    await tick();
    // The pressed button was disabled while the server had the call, which drops its focus.
    if (document.activeElement === document.body) focusBegun();
    return undefined;
  };

  const focusBegun = (): void => {
    const node =
      form === undefined
        ? element?.querySelectorAll<HTMLElement>(".choices button")[begunWith]
        : element?.querySelector<HTMLElement>("form [data-first]");
    node?.focus();
  };

  const begin = async (choice: Choice, index: number): Promise<void> => {
    begunWith = index;
    // Any decision on this item is going on from the ones settled before it.
    needsYou.dropQuiet(item.key);
    if (choice.form === undefined) {
      choice.run?.();
      return;
    }
    form = choice.form;
    complaint = "";
    if (form === "edit" && item.kind === "constraint") {
      typed = item.constraint.rule;
      typedWhy = item.constraint.why ?? "";
    } else typed = "";
    await tick();
    focusBegun();
  };

  const cancel = async (): Promise<void> => {
    form = undefined;
    typed = "";
    complaint = "";
    await tick();
    focusBegun();
  };

  const answerPlanner = async (
    goalId: string,
    questionId: string,
  ): Promise<void> => {
    const targetId = needsYou.targetId;
    const sent = await act(undefined, (url, target) =>
      app.client.answerPlannerQuestion(url, target, goalId, questionId),
    );
    // Not if the operator went on elsewhere meanwhile.
    if (
      sent === undefined ||
      !app.needsYouOpen ||
      app.viewTargetId !== targetId
    )
      return;
    void applyPlace(app, {
      kind: "goal",
      targetId,
      goalId,
      tab: "chat",
      session: sent.goalSessionId,
    });
  };

  let choices = $derived.by((): readonly Choice[] => {
    const { client } = app;
    switch (item.kind) {
      case "critical_action": {
        const { action, goalId } = item;
        const answer = (label: string, words: string): Choice => ({
          label,
          run: () =>
            void act(words, (url, targetId) =>
              client.answerGoalQuestion(
                url,
                targetId,
                goalId,
                action.actionId,
                { critical_action: [label] },
                action.goalSessionId,
              ),
            ),
        });
        return action.kind === "stop"
          ? [
              answer("Stop worker", "Stop approved"),
              answer("Don't stop", "Not stopped"),
            ]
          : [
              answer("Approve once", "Approved once"),
              answer("Read-only instead", "Read-only instead"),
              answer("Deny", "Denied"),
            ];
      }
      case "agent_question":
        return [
          {
            label: "Open the chat",
            run: () => void applyPlace(app, link.place),
          },
        ];
      case "planner_question": {
        const { goalId, question } = item;
        return [
          {
            label: "Answer",
            run: () => void answerPlanner(goalId, question.questionId),
          },
          {
            label: "Dismiss",
            run: () =>
              void act("Dismissed", (url, targetId) =>
                client.dismissPlannerQuestion(
                  url,
                  targetId,
                  goalId,
                  question.questionId,
                ),
              ),
          },
        ];
      }
      case "triage_pending": {
        const triageId = item.subjectId;
        return [
          {
            label: "Re-triage",
            run: () =>
              void act("Re-triage started", (url, targetId) =>
                client.retriage(url, targetId, triageId),
              ),
          },
          { label: "Mark valid", form: "valid" },
          { label: "Dismiss…", form: "dismiss" },
        ];
      }
      case "report_waiting": {
        const reportId = item.subjectId;
        const stage = reportOf(item)?.stage === "triage" ? "triage" : "review";
        return [
          {
            label: `Re-run ${stage}`,
            run: () =>
              void act(`Re-run of the ${stage} started`, (url, targetId) =>
                client.decideReport(url, targetId, reportId, {
                  action: "rerun",
                }),
              ),
          },
          { label: "Accept", form: "accept" },
          { label: "Return…", form: "return" },
        ];
      }
      case "constraint": {
        const { constraint } = item;
        const approve = (label: string): Choice => ({
          label,
          run: () =>
            void act("Approved", (url, targetId) =>
              client.approveConstraint(url, targetId, constraint.id),
            ),
        });
        return constraint.duplicateOf === null
          ? [
              approve("Approve"),
              { label: "Edit and approve", form: "edit" },
              { label: "Reject…", form: "reject" },
            ]
          : [
              {
                label: "Discard duplicate",
                run: () =>
                  void act("Duplicate discarded", (url, targetId) =>
                    client.rejectConstraint(
                      url,
                      targetId,
                      constraint.id,
                      duplicateReason(constraint),
                    ),
                  ),
              },
              approve("Approve anyway"),
            ];
      }
      case "goal_paused": {
        const { goalId } = item;
        return [
          {
            label: "Resume",
            run: () =>
              void act("Resumed", (url, targetId) =>
                client.pauseGoal(url, targetId, goalId, { paused: false }),
              ),
          },
        ];
      }
      // Read on its page, and gone with the goal's next round: nothing to decide here.
      case "round_stopped":
        return [];
      default: {
        // The intent's own actions, as its row on the Intents tab offers them.
        const { intent } = item;
        const proposal = item.kind === "approval" || item.kind === "side_quest";
        return intentActs(app, intent, goal?.status).flatMap(
          (each): readonly Choice[] => {
            if (each.disabled === true) return [];
            if (proposal && each.id === "approve")
              return [
                {
                  label: each.label,
                  run: () =>
                    void act("Approved", (url, targetId) =>
                      client.approveIntent(url, targetId, intent.intentId),
                    ),
                },
              ];
            if (proposal && each.id === "reject")
              return [{ label: each.label, form: "decline" }];
            if (!proposal && (each.id === "run" || each.id === "resume"))
              return [
                {
                  label: each.label,
                  run: () => void actOnIntent(app, intent, each.id, () => {}),
                },
              ];
            return [];
          },
        );
      }
    }
  });

  let shownForm = $derived(form === undefined ? undefined : FORMS[form]);
  let asksWords = $derived(
    form !== undefined && form !== "valid" && form !== "accept",
  );

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    const words = typed.trim();
    if (busy || (asksWords && words === "")) return;
    const { client } = app;
    const { key } = item;
    const id = key.slice(key.indexOf(":") + 1);
    complaint = "";
    switch (form) {
      case "decline":
        // The route's rule, checked first, as the Intents tab's dialog does.
        if (!isSpecificReason(words)) {
          complaint = SPECIFIC_REASON_REFUSAL;
          return;
        }
        void act("Declined", (url, targetId) =>
          client.rejectIntent(url, targetId, id, { reason: words }),
        );
        return;
      case "dismiss":
        void act("Dismissed", (url, targetId) =>
          client.dismissTriage(url, targetId, id, words),
        );
        return;
      case "valid":
        void act("Marked valid", (url, targetId) =>
          client.markTriageValid(url, targetId, id),
        );
        return;
      case "accept":
        void act("Accepted", (url, targetId) =>
          client.decideReport(url, targetId, id, { action: "accept" }),
        );
        return;
      case "return":
        void act("Returned", (url, targetId) =>
          client.decideReport(url, targetId, id, {
            action: "return",
            notes: words,
          }),
        );
        return;
      case "reject":
        void act("Rejected", (url, targetId) =>
          client.rejectConstraint(url, targetId, id, words),
        );
        return;
      case "edit": {
        const why = typedWhy.trim();
        void act("Approved with your words", (url, targetId) =>
          client.approveConstraint(url, targetId, id, {
            rule: words,
            why: why === "" ? null : why,
          }),
        );
        return;
      }
      case undefined:
        return;
    }
  };

  /** Typed and never sent, when the item was settled elsewhere. */
  let unsent = $derived(asksWords ? typed.trim() : "");
</script>

{#snippet chipRow()}
  <div class="chips">
    {#each text.chips as chip, index (chip)}
      <span
        class={[
          "chip",
          {
            warn: index === 0 && text.agentWaits && row.settled === undefined,
          },
        ]}>{chip}</span
      >
    {/each}
    {#if text.agentWaits && row.settled === undefined}
      <span class="agent-waits">an agent is waiting</span>
    {/if}
  </div>
{/snippet}

{#if row.settled !== undefined}
  <li
    bind:this={element}
    class={["quiet", { open }]}
    data-item={item.key}
    data-settled
    style:min-height={height === undefined ? undefined : `${String(height)}px`}
  >
    {@render chipRow()}
    <h2 class={["headline", { clamp: !open }]}>{text.headline}</h2>
    {#if (open || text.whole) && text.rest !== ""}
      <QuestionRest rest={text.rest} />
    {/if}
    <p class="settled" role="status">
      <IconCheck width="12" height="12" aria-hidden="true" />
      <span
        >{row.settled.words}
        <span class="ago">· {settledWords(row.settled.at, now)}</span></span
      >
    </p>
    {#if row.settled.notice !== undefined}
      <p class="notice">{row.settled.notice}</p>
    {/if}
    {#if unsent !== ""}
      <p class="notice" data-unsent>
        What you had written was not sent: “{unsent}”
      </p>
    {/if}
  </li>
{:else}
  <li
    bind:this={element}
    class={["item", { open }]}
    data-item={item.key}
    aria-labelledby="{uid}-headline"
  >
    <div class="said" bind:this={said}>
      <div class="top">
        {@render chipRow()}
        <span class="wait narrow">{waitingWords(item.since, now)}</span>
        <span class="narrow"
          ><OpenAsPage {app} place={link.place} label={link.label} /></span
        >
      </div>
      <h2
        id="{uid}-headline"
        tabindex="-1"
        class={["headline", { clamp: !open && !text.whole }]}
      >
        {text.headline}
      </h2>
      {#if (open || text.whole) && text.rest !== ""}
        <QuestionRest rest={text.rest} />
      {/if}
      {#if item.kind === "goal_paused"}
        <!-- Never cut: what the operator has to do is in the reason (A26 S5). -->
        <p class="line">
          <PlaceLink {app} place={link.place}
            >Round {item.pause.roundNumber}</PlaceLink
          >
          · <When at={item.pause.at} {now} />
        </p>
        <p class="line strong" data-part="reason">
          <LinkedText
            {app}
            text={item.pause.reason}
            goalId={item.goalId}
            intents={goalIntents}
          />
        </p>
        {#if item.pause.constraint !== null}
          <p class="line" data-part="constraint">
            Constraint <ConstraintRule
              {app}
              constraint={item.pause.constraint}
            />
          </p>
        {/if}
      {/if}
      {#each text.lines as line, index (index)}
        <p
          class={[
            "line",
            {
              clamp: !open && !text.whole && line.whole !== true,
              // What is decided is this text: not in the quiet colour of the rest.
              strong: line.label === "Message",
            },
          ]}
        >
          {#if line.label !== undefined}<span class="label">{line.label}:</span
            >{" "}{/if}{line.text}
        </p>
      {/each}
      {#if refusal !== "" || complaint !== ""}
        <p class="refusal" role="alert">
          {complaint !== "" ? complaint : refusal}
        </p>
      {/if}
      {#if !text.whole && (open || cut || text.rest !== "")}
        <button
          type="button"
          class="read"
          aria-expanded={open}
          aria-describedby="{uid}-headline"
          onclick={() => (open = !open)}
        >
          {#if open}<IconAngleUp
              width="10"
              height="10"
              aria-hidden="true"
            />Show less{:else}<IconAngleDown
              width="10"
              height="10"
              aria-hidden="true"
            />Read all{/if}
        </button>
      {/if}
      {#if shownForm !== undefined}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <form
          onsubmit={submit}
          onkeydown={(event) => {
            if (event.key !== "Escape" || busy) return;
            event.stopPropagation();
            void cancel();
          }}
        >
          {#if asksWords}
            <label for="{uid}-typed">{shownForm.asks}</label>
            <textarea
              id="{uid}-typed"
              data-first
              rows="3"
              maxlength={form === "edit"
                ? MAX_CONSTRAINT_RULE_CHARS
                : form === "reject"
                  ? MAX_CONSTRAINT_WHY_CHARS
                  : undefined}
              bind:value={typed}
              disabled={busy}></textarea>
            {#if form === "edit"}
              <label for="{uid}-why">Why</label>
              <textarea
                id="{uid}-why"
                rows="2"
                maxlength={MAX_CONSTRAINT_WHY_CHARS}
                bind:value={typedWhy}
                disabled={busy}></textarea>
            {/if}
          {:else}
            <p class="asks" data-first tabindex="-1">{shownForm.asks}</p>
          {/if}
          {#if form === "edit" && item.kind === "constraint"}
            <p class="note">{approvalNote(item.constraint)}</p>
          {:else if shownForm.note !== undefined}
            <p class="note">{shownForm.note}</p>
          {/if}
          <div class="buttons">
            <Button
              size="sm"
              type="submit"
              loading={busy}
              disabled={asksWords && typed.trim() === ""}
              >{shownForm.submit}</Button
            >
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onclick={() => void cancel()}>Cancel</Button
            >
          </div>
        </form>
      {/if}
    </div>
    <div class="aside">
      <div class="when wide">
        <span class="wait">{waitingWords(item.since, now)}</span>
        <OpenAsPage {app} place={link.place} label={link.label} />
      </div>
      {#if goalName !== ""}
        <p class="goal" title={goalName}>
          <span class="narrow">Goal:{" "}</span>{goalName}
        </p>
      {/if}
      {#if form === undefined && choices.length > 0}
        <div
          class="buttons choices"
          role="group"
          aria-labelledby="{uid}-headline"
        >
          {#each choices as choice, index (choice.label)}
            <Button
              size="sm"
              variant={index === 0 ? "neutral" : "outline"}
              disabled={busy}
              onclick={() => void begin(choice, index)}>{choice.label}</Button
            >
          {/each}
        </div>
      {/if}
    </div>
  </li>
{/if}

<style>
  li {
    box-sizing: border-box;
    border-bottom: 1px solid var(--border-base);
  }
  .item {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 364px;
    align-items: start;
    gap: 32px;
    padding: 14px 12px 16px;
  }
  .item.open {
    background: var(--bg-layer-01);
  }
  .said,
  .quiet {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .top,
  .chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-height: 20px;
  }
  .chip {
    box-sizing: border-box;
    flex: none;
    height: 18px;
    padding: 0 6px;
    border: 1px solid var(--border-strong);
    border-radius: 3px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .chip.warn {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .agent-waits {
    color: var(--state-fg-warning);
    font: 400 12px/16px var(--font-sans);
  }
  .headline {
    max-width: 700px;
    margin: 0;
    /* Focus scrolls to it: with its chips above, not cut at the edge. */
    scroll-margin: 44px 0;
    color: var(--text-base);
    font: 500 14px/21px var(--font-sans);
    overflow-wrap: anywhere;
    text-wrap: pretty;
  }
  .headline:focus-visible,
  .asks:focus-visible {
    border-radius: 3px;
    outline: 2px solid var(--border-focus);
    outline-offset: 3px;
  }
  .open .headline {
    max-width: 540px;
  }
  .clamp {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .line {
    max-width: 700px;
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
    text-wrap: pretty;
  }
  .line.clamp {
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .open .line {
    max-width: 540px;
  }
  .line.strong {
    color: var(--text-base);
  }
  .label {
    color: var(--text-muted);
  }
  .refusal {
    max-width: 700px;
    margin: 0;
    color: var(--state-fg-danger);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .read {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 5px;
    height: 24px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .read:focus-visible {
    border-radius: 3px;
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-width: 540px;
    padding-top: 6px;
  }
  form label,
  .asks {
    margin: 0;
    color: var(--text-base);
    font: 500 13px/20px var(--font-sans);
  }
  textarea {
    box-sizing: border-box;
    width: 100%;
    padding: 8px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    resize: vertical;
  }
  .note,
  .notice {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }

  /* The decisions stay in view while a long text is read beside them. */
  .aside {
    position: sticky;
    top: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .when {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 28px;
    margin-top: -4px;
  }
  .wait,
  .goal {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .wait {
    white-space: nowrap;
  }
  .goal {
    overflow: hidden;
    margin: -8px 0 0;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .buttons :global(.btn) {
    min-height: 30px;
  }
  .choices :global(.btn) {
    color: var(--text-base);
    font-weight: 500;
  }
  .narrow {
    display: none;
  }

  .quiet {
    padding: 14px 12px;
    background: var(--bg-deep);
  }
  .quiet .headline {
    color: var(--text-muted);
    font-weight: 400;
  }
  .quiet .headline.clamp {
    -webkit-line-clamp: 1;
    line-clamp: 1;
  }
  .settled {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin: 0;
    color: var(--text-base);
    font: 500 13px/20px var(--font-sans);
  }
  .settled :global(svg) {
    flex: none;
  }
  .ago {
    color: var(--text-muted);
    font-weight: 400;
  }

  /* The page's width, not the window's: the rail takes some of it, and hides. */
  @container (max-width: 860px) {
    /* A column, not a grid: a grid's rows would hold the decisions that stick below. */
    .item {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
      padding: 8px 12px 16px;
    }
    .top {
      min-height: 44px;
    }
    .top .chips {
      flex: 1;
    }
    .wide {
      display: none;
    }
    .narrow {
      display: inline-flex;
    }
    .goal {
      margin: 0;
    }
    .goal .narrow {
      display: inline;
    }
    /* Its own row, stuck to the window's edge while a long item is read above it. */
    .aside {
      display: contents;
    }
    .open .choices {
      position: sticky;
      bottom: 0;
      margin: 0 -12px;
      padding: 10px 12px;
      border-top: 1px solid var(--border-base);
      background: var(--bg-layer-01);
    }
    .buttons :global(.btn) {
      min-height: 44px;
      padding: 0 14px;
      font-size: 13px;
    }
  }
</style>
