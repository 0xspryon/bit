<script lang="ts">
  /**
   * A target's constraints (surface tree ST3b-2): the rules agents are given per node of
   * the surface tree, inherited down it.
   *
   * Two tabs. **Waiting for you**: what a goal's butler sent on — every policy rule a
   * worker proposed, a rule the butler was not sure of, and a proposal it judged a duplicate,
   * shown beside the approved rule it repeats. Given to no agent until approved. **Approved**:
   * what agents are given, grouped by node in tree order, the whole target first.
   *
   * The operator writes a rule here too (approved on save), or says one in a goal chat, where
   * the goal agent saves it for them and it shows their words (round savepause1). They edit
   * one in place, move it to another node, retire it (the next planning round is told the
   * intents it blocked can be explored again) or delete it (nobody is told). Every write answers with the whole view.
   * Which running workers are told is the server's work, after the write: nothing here
   * steers anybody.
   *
   * A rule has an address of its own (A26): the page opens on the tab that holds it, scrolls
   * to it and marks it, or says it is no longer there. A rule a planner agent paused a goal
   * for says so on top until the goal is resumed.
   */
  import { tick } from "svelte";

  import {
    CONSTRAINT_KIND_LABELS,
    CONSTRAINT_KINDS_HINT,
    MAX_CONSTRAINT_RULE_CHARS,
    MAX_CONSTRAINT_WHY_CHARS,
    WHOLE_TARGET_LABEL,
    type ConstraintEvidence,
    type ConstraintKind,
    type ConstraintView,
  } from "@bit/contracts";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import FromChat from "../components/FromChat.svelte";
  import MenuButton from "../components/MenuButton.svelte";
  import Modal from "../components/Modal.svelte";
  import NodeField from "../components/NodeField.svelte";
  import When from "../components/When.svelte";
  import {
    IconEllipsisH,
    IconPause,
    IconPlus,
    IconSearch,
    IconTrash,
  } from "../icons";
  import {
    approvalNote,
    decisionWords,
    duplicateReason,
    editNote,
    intentsCount,
    matchingConstraints,
    matchingGroups,
    proposedBy,
    ruleStart,
    waitingReason,
    withButlerWords,
  } from "../constraintsText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const constraints = $derived(app.constraints);
  const view = $derived(constraints.view);
  const waiting = $derived(view?.waiting ?? []);
  const groups = $derived(view?.approved ?? []);
  const approvedCount = $derived(
    groups.reduce((sum, group) => sum + group.constraints.length, 0),
  );
  const withButler = $derived(view?.withButler ?? 0);
  const nodePaths = $derived(view?.nodePaths ?? []);
  const empty = $derived(
    view !== undefined && waiting.length === 0 && approvedCount === 0,
  );

  let query = $state("");
  const waitingShown = $derived(
    matchingConstraints(waiting, query, app.harnesses),
  );
  const groupsShown = $derived(matchingGroups(groups, query, app.harnesses));

  /** The tab the operator chose; until they choose, Waiting when anything waits. */
  let chosenTab = $state<"waiting" | "approved" | undefined>(undefined);
  const tab = $derived(
    chosenTab ?? (waiting.length > 0 ? "waiting" : "approved"),
  );

  /* ── The one rule an address opens (A26, S11) ─────────────────────────── */
  let page = $state<HTMLElement>();
  const openIn = $derived(
    waiting.some((each) => each.id === constraints.openId)
      ? "waiting"
      : groups.some((group) =>
            group.constraints.some((each) => each.id === constraints.openId),
          )
        ? "approved"
        : undefined,
  );
  /** The rule the last landing was on, and the one a finished read did not have. */
  let landedId = "";
  let goneId = $state("");
  const gone = $derived(
    constraints.openId !== "" &&
      goneId === constraints.openId &&
      openIn === undefined,
  );
  $effect(() => {
    const id = constraints.openId;
    if (id === "") landedId = "";
    if (id === "" || view === undefined) return;
    if (openIn === undefined) {
      // Only once this visit's read is in: the last visit's page may not have it yet.
      if (!constraints.reading && constraints.detail === "") goneId = id;
      return;
    }
    if (landedId === id) return;
    landedId = id;
    query = "";
    chosenTab = openIn;
    void tick().then(() =>
      page
        ?.querySelector(`[data-constraint="${CSS.escape(id)}"]`)
        ?.scrollIntoView?.({ block: "center" }),
    );
  });

  /** The goals this rule has paused right now; none once they are resumed. */
  const pausedBy = (constraintId: string) =>
    app.goals.filter(
      (goal) =>
        goal.status === "paused" &&
        goal.pausedByPlanner?.constraint?.constraintId === constraintId,
    );

  /** "How constraints reach agents": the empty state shows it; later the subtitle opens it. */
  let guideOpen = $state(false);

  const blank = (text: string) => text.trim() === "";
  const whyOf = (text: string): string | null =>
    blank(text) ? null : text.trim();
  /** A typed node path as a request names it: blank is the whole target. */
  const nodeOf = (text: string): string | null =>
    blank(text) ? null : text.trim();
  const forget = () => {
    constraints.detail = "";
    constraints.nearest = [];
  };

  /* ── Writing a constraint ──────────────────────────────────────────────── */
  let composing = $state(false);
  let draftNode = $state("");
  let draftKind = $state<ConstraintKind>("policy");
  let draftRule = $state("");
  let draftWhy = $state("");
  const openComposer = () => {
    forget();
    composing = true;
    draftNode = "";
    draftKind = "policy";
    draftRule = "";
    draftWhy = "";
    editingId = "";
  };
  const closeComposer = () => {
    composing = false;
  };
  const saveDraft = async () => {
    const saved = await constraints.write({
      nodePath: nodeOf(draftNode),
      kind: draftKind,
      rule: draftRule.trim(),
      why: whyOf(draftWhy),
    });
    if (saved) {
      closeComposer();
      chosenTab = "approved";
    }
  };

  /* ── An approved rule: edit in place, move, retire, delete ─────────────── */
  let editingId = $state("");
  let editRule = $state("");
  let editWhy = $state("");
  let moving = $state<ConstraintView | undefined>(undefined);
  let moveNode = $state("");
  let retiring = $state<ConstraintView | undefined>(undefined);
  let deleting = $state<ConstraintView | undefined>(undefined);
  let reviewTicked = $state(false);
  /** The approved rule whose blocked intents are listed under it. */
  let blockedOpenId = $state("");

  const startEdit = (constraint: ConstraintView) => {
    forget();
    editingId = constraint.id;
    editRule = constraint.rule;
    editWhy = constraint.why ?? "";
    composing = false;
  };
  const saveEdit = async () => {
    if (
      await constraints.edit(editingId, {
        rule: editRule.trim(),
        why: whyOf(editWhy),
      })
    )
      editingId = "";
  };
  const startMove = (constraint: ConstraintView) => {
    forget();
    moving = constraint;
    moveNode = constraint.nodePath ?? "";
  };
  const move = async () => {
    const constraint = moving;
    if (constraint === undefined) return;
    if (await constraints.move(constraint.id, nodeOf(moveNode)))
      moving = undefined;
  };
  const retire = async () => {
    const constraint = retiring;
    if (constraint === undefined) return;
    await constraints.retire(constraint.id);
    retiring = undefined;
  };
  const startDelete = (constraint: ConstraintView) => {
    forget();
    deleting = constraint;
    reviewTicked = false;
  };
  const remove = async () => {
    const constraint = deleting;
    if (constraint === undefined) return;
    await constraints.delete(constraint.id);
    deleting = undefined;
  };
  const pickAction = (id: string, constraint: ConstraintView) => {
    if (id === "edit") startEdit(constraint);
    else if (id === "move") startMove(constraint);
    else if (id === "retire") {
      forget();
      retiring = constraint;
    } else startDelete(constraint);
  };

  /* ── A waiting rule: approve, edit and approve, reject ─────────────────── */
  let rejectingId = $state("");
  let rejectReason = $state("");
  let rewordingId = $state("");
  let rewordRule = $state("");
  let rewordWhy = $state("");

  const startReject = (constraint: ConstraintView) => {
    forget();
    rejectingId = constraint.id;
    rejectReason = "";
    rewordingId = "";
  };
  const reject = async () => {
    if (await constraints.reject(rejectingId, rejectReason.trim()))
      rejectingId = "";
  };
  const startReword = (constraint: ConstraintView) => {
    forget();
    rewordingId = constraint.id;
    rewordRule = constraint.rule;
    rewordWhy = constraint.why ?? "";
    rejectingId = "";
  };
  const approveReworded = async () => {
    if (
      await constraints.approve(rewordingId, {
        rule: rewordRule.trim(),
        why: whyOf(rewordWhy),
      })
    )
      rewordingId = "";
  };
  const approve = (constraint: ConstraintView) => {
    forget();
    void constraints.approve(constraint.id);
  };
  const discard = (constraint: ConstraintView) => {
    forget();
    void constraints.reject(constraint.id, duplicateReason(constraint));
  };

  /** A node the last refusal offered: into whichever node field is open. */
  const takeNearest = (path: string) => {
    if (moving !== undefined) moveNode = path;
    else if (composing) draftNode = path;
  };

  /* ── Links ─────────────────────────────────────────────────────────────── */
  const follow = (place: Place, event: MouseEvent) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  };
  const goalPlace = (goalId: string): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "overview",
  });
  const intentPlace = (goalId: string, intentId: string): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "intents",
    intent: intentId,
  });
  const attemptPlace = (constraint: ConstraintView): Place | undefined => {
    const proposer = constraint.proposer;
    return proposer === null || proposer.attemptId === null
      ? undefined
      : {
          kind: "attempt",
          targetId: app.viewTargetId,
          attemptId: proposer.attemptId,
          ...(proposer.goalId === null ? {} : { goalId: proposer.goalId }),
          ...(proposer.intentId === null
            ? {}
            : { intentId: proposer.intentId }),
        };
  };
  const evidencePlace = (evidence: ConstraintEvidence): Place | undefined =>
    evidence.kind === "observation" &&
    evidence.goalId !== undefined &&
    evidence.intentId !== undefined
      ? {
          kind: "goal",
          targetId: app.viewTargetId,
          goalId: evidence.goalId,
          tab: "intents",
          intent: evidence.intentId,
          observation: evidence.ref,
        }
      : undefined;
  const evidenceLabel = (evidence: ConstraintEvidence): string =>
    evidence.kind === "request" ? `req ${evidence.ref}` : evidence.ref;
  const tooLong = (text: string, most: number) => text.trim().length > most;
</script>

{#snippet chip(kind: ConstraintKind)}
  <span class={["chip", kind]} data-part="kind"
    >{CONSTRAINT_KIND_LABELS[kind]}</span
  >
{/snippet}

{#snippet nodeName(nodePath: string | null)}
  {#if nodePath === null}{WHOLE_TARGET_LABEL}{:else}<span class="mono"
      >{nodePath}</span
    >{/if}
{/snippet}

{#snippet evidenceLinks(constraint: ConstraintView)}
  {#each constraint.evidence as evidence, index (`${evidence.kind}:${evidence.ref}`)}
    {@const place = evidencePlace(evidence)}
    {#if index > 0}<span class="sep" aria-hidden="true">,</span>{/if}
    {#if place === undefined}
      <span class="ref mono">{evidenceLabel(evidence)}</span>
    {:else}
      <a
        class="ref mono"
        href={pathOf(place)}
        onclick={(event) => follow(place, event)}>{evidenceLabel(evidence)}</a
      >
    {/if}
  {/each}
{/snippet}

<!-- The goal and the intent a rule was proposed under; `lead` opens it with a separator. -->
{#snippet goalAndIntent(constraint: ConstraintView, lead: boolean)}
  {@const proposer = constraint.proposer}
  {#if proposer !== null && proposer.goalId !== null}
    {@const goalId = proposer.goalId}
    {#if lead}<span class="sep" aria-hidden="true">·</span>{/if}
    <a
      class="goal"
      title={proposer.goalTitle ?? undefined}
      href={pathOf(goalPlace(goalId))}
      onclick={(event) => follow(goalPlace(goalId), event)}
      >{proposer.goalTitle ?? goalId}</a
    >
    {#if proposer.intentId !== null}
      {@const intentId = proposer.intentId}
      <span class="sep" aria-hidden="true">›</span>
      <a
        class="intent mono"
        title={proposer.intentQuestion ?? undefined}
        href={pathOf(intentPlace(goalId, intentId))}
        onclick={(event) => follow(intentPlace(goalId, intentId), event)}
        >{proposer.intentQuestion ?? intentId}</a
      >
    {/if}
  {/if}
{/snippet}

{#snippet attemptLink(constraint: ConstraintView)}
  {@const attempt = attemptPlace(constraint)}
  {#if attempt !== undefined && constraint.proposer?.attemptNumber != null}
    <span class="sep" aria-hidden="true">·</span>
    <a href={pathOf(attempt)} onclick={(event) => follow(attempt, event)}
      >Attempt {constraint.proposer.attemptNumber}</a
    >
  {/if}
{/snippet}

<!-- An approved rule's line: who wrote it, where, from what, who approved it, when. -->
{#snippet provenance(constraint: ConstraintView)}
  <p class="by" data-part="provenance">
    {#if constraint.fromChat === undefined}
      <span>{proposedBy(constraint, app.harnesses)}</span>
    {:else}
      <FromChat
        from={constraint.fromChat}
        targetId={app.viewTargetId}
        onplace={(place) => void applyPlace(app, place)}
      />
    {/if}
    {@render goalAndIntent(constraint, true)}
    {@render attemptLink(constraint)}
    {#if constraint.evidence.length > 0}
      <span class="sep" aria-hidden="true">·</span>
      <span>from {@render evidenceLinks(constraint)}</span>
    {/if}
    {#if constraint.proposer !== null}
      <span class="sep" aria-hidden="true">·</span>
      <span>{decisionWords(constraint)}</span>
    {/if}
    {#if constraint.decidedAt !== null}
      <span class="sep" aria-hidden="true">·</span>
      <When at={constraint.decidedAt} />
    {/if}
    {#if constraint.editedAt !== null}
      <span class="sep" aria-hidden="true">·</span>
      <span>changed by you <When at={constraint.editedAt} /></span>
    {/if}
    {#if constraint.blocked.length > 0}
      <span class="sep" aria-hidden="true">·</span>
      <button
        class="link blocked"
        aria-expanded={blockedOpenId === constraint.id}
        onclick={() =>
          (blockedOpenId =
            blockedOpenId === constraint.id ? "" : constraint.id)}
        >blocked {intentsCount(constraint.blocked.length)}</button
      >
    {/if}
  </p>
  {#if constraint.fromChat !== undefined}
    <p class="said" data-part="said">“{constraint.fromChat.words}”</p>
  {/if}
{/snippet}

{#snippet blockedList(constraint: ConstraintView, withGoal: boolean)}
  <ul class="blocked-list" data-part="blocked">
    {#each constraint.blocked as intent (intent.intentId)}
      {@const place = intentPlace(intent.goalId, intent.intentId)}
      <li>
        <a href={pathOf(place)} onclick={(event) => follow(place, event)}
          >{intent.question}</a
        >{#if withGoal}{` · ${intent.goalTitle}`}{/if}
      </li>
    {/each}
  </ul>
{/snippet}

<!-- Why a write was refused, and the nodes the refusal offers instead. -->
{#snippet refusal()}
  {#if constraints.detail !== ""}
    <div class="notice" data-part="refusal">
      <Banner tone="danger">{constraints.detail}</Banner>
      {#if constraints.nearest.length > 0}
        <p class="nearest">
          Closest nodes:
          {#each constraints.nearest as path (path)}
            <button class="near mono" onclick={() => takeNearest(path)}
              >{path}</button
            >
          {/each}
        </p>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet composer()}
  <section class="card compose" aria-label="New constraint">
    <label class="field-label first" for="constraint-node"
      >Where it applies</label
    >
    <NodeField
      id="constraint-node"
      bind:value={draftNode}
      paths={nodePaths}
      disabled={constraints.busy}
    />
    <span class="field-label" id="constraint-kind-label">Kind</span>
    <div class="seg" role="radiogroup" aria-labelledby="constraint-kind-label">
      {#each ["policy", "behavioural"] as const as kind (kind)}
        <button
          type="button"
          role="radio"
          aria-checked={draftKind === kind}
          class={["seg-item", draftKind === kind && "on"]}
          disabled={constraints.busy}
          onclick={() => (draftKind = kind)}
          >{CONSTRAINT_KIND_LABELS[kind]}</button
        >
      {/each}
    </div>
    <p class="hint">{CONSTRAINT_KINDS_HINT}</p>
    <label class="field-label" for="constraint-rule">Rule</label>
    <textarea
      id="constraint-rule"
      class="prose"
      rows="2"
      maxlength={MAX_CONSTRAINT_RULE_CHARS}
      placeholder="One sentence a worker can follow"
      bind:value={draftRule}
      disabled={constraints.busy}></textarea>
    <label class="field-label" for="constraint-why"
      >Why <span class="optional">(optional for you)</span></label
    >
    <textarea
      id="constraint-why"
      rows="1"
      maxlength={MAX_CONSTRAINT_WHY_CHARS}
      bind:value={draftWhy}
      disabled={constraints.busy}></textarea>
    <div class="foot">
      <p class="note">
        Saved approved. Workers running there are steered now; new ones get it
        in their prompt.
      </p>
      <div class="buttons">
        <Button size="sm" variant="quiet" onclick={closeComposer}>Cancel</Button
        >
        <Button
          size="sm"
          variant="primary"
          loading={constraints.busy}
          disabled={blank(draftRule) ||
            tooLong(draftRule, MAX_CONSTRAINT_RULE_CHARS)}
          onclick={() => void saveDraft()}>Save constraint</Button
        >
      </div>
    </div>
  </section>
{/snippet}

{#snippet guide()}
  <section class="card guide" aria-label="How constraints reach agents">
    <h2>How constraints reach agents</h2>
    <ul>
      <li>
        A constraint sits on one node of the surface tree, or on the whole
        target. Every agent whose intent names that node or one below it is
        given it; an agent on a node above it, or beside it, is not.
      </li>
      <li>
        A worker gets its constraints in its prompt, and is told at once when
        one is approved, changed, moved or retired where it works. Planners read
        every approved constraint in their briefing.
      </li>
      <li>
        Workers propose constraints as they learn them. A goal's butler approves
        a behavioural rule that its evidence shows; every policy rule, and any
        rule the butler is not sure of, waits here for you.
      </li>
      <li>
        Tell a goal chat a rule that holds from now on, and the goal agent saves
        it for you, approved as one you write here.
      </li>
      <li>
        A worker whose only way on breaks a constraint ends its attempt as
        blocked by it. Retiring the rule tells the next planning round those
        intents can be explored again; deleting it tells nobody.
      </li>
    </ul>
  </section>
{/snippet}

{#snippet waitingCard(constraint: ConstraintView)}
  {@const attempt = attemptPlace(constraint)}
  {@const duplicate = constraint.duplicateOf}
  <section
    class={["card waiting", constraints.openId === constraint.id && "marked"]}
    data-constraint={constraint.id}
  >
    <header class="card-head">
      {@render chip(constraint.kind)}
      <span class="where" title={constraint.nodePath ?? undefined}
        >{@render nodeName(constraint.nodePath)}</span
      >
      <span class="proposed" data-part="proposed">
        <span>{proposedBy(constraint, app.harnesses)}</span>
        {#if attempt !== undefined && constraint.proposer?.attemptNumber != null}
          <span class="sep" aria-hidden="true">·</span>
          <a href={pathOf(attempt)} onclick={(event) => follow(attempt, event)}
            >Attempt {constraint.proposer.attemptNumber}</a
          >
        {/if}
        <span class="sep" aria-hidden="true">·</span>
        <When at={constraint.createdAt} />
      </span>
    </header>
    <div class="card-body">
      {#if rewordingId === constraint.id}
        <label class="field-label first" for="constraint-reword-rule"
          >Rule</label
        >
        <!-- svelte-ignore a11y_autofocus -->
        <textarea
          id="constraint-reword-rule"
          class="prose"
          rows="2"
          autofocus
          maxlength={MAX_CONSTRAINT_RULE_CHARS}
          bind:value={rewordRule}
          disabled={constraints.busy}></textarea>
        <label class="field-label" for="constraint-reword-why">Why</label>
        <textarea
          id="constraint-reword-why"
          rows="1"
          maxlength={MAX_CONSTRAINT_WHY_CHARS}
          bind:value={rewordWhy}
          disabled={constraints.busy}></textarea>
      {:else}
        <p class="body">{constraint.rule}</p>
      {/if}
      <dl class="facts">
        {#if constraint.why !== null && rewordingId !== constraint.id}
          <dt>Why</dt>
          <dd>{constraint.why}</dd>
        {/if}
        {#if constraint.proposer !== null && constraint.proposer.goalId !== null}
          <dt>Goal</dt>
          <dd class="by inline">
            {@render goalAndIntent(constraint, false)}
          </dd>
        {/if}
        {#if constraint.evidence.length > 0}
          <dt>Evidence</dt>
          <dd>{@render evidenceLinks(constraint)}</dd>
        {/if}
      </dl>
      <p class="remark" data-part="remark">
        {waitingReason(constraint)}
        <!-- A goal's end is not the butler's: its fixed remark is the line above (ST3c, L6). -->
        {#if constraint.remark !== null && constraint.sentBy !== "goal_end"}
          <span class="butler-remark">The butler: “{constraint.remark}”</span>
        {/if}
      </p>
      {#if duplicate !== null}
        <div class="compare" data-part="compare">
          <div>
            <h3 class="k">This proposal</h3>
            <p>{constraint.rule}</p>
          </div>
          <div>
            <h3 class="k">
              Approved ·
              {#if duplicate.nodePath === constraint.nodePath}same node{:else}{@render nodeName(
                  duplicate.nodePath,
                )}{/if}
              {#if duplicate.decidedBy !== null}
                · by {duplicate.decidedBy === "butler" ? "the butler" : "you"}
              {/if}
              {#if duplicate.decidedAt !== null}
                <When at={duplicate.decidedAt} />
              {/if}
            </h3>
            <p>{duplicate.rule}</p>
          </div>
        </div>
      {/if}
      {#if rejectingId === constraint.id}
        <label class="field-label" for="constraint-reject-reason"
          >Why it is not kept</label
        >
        <!-- svelte-ignore a11y_autofocus -->
        <textarea
          id="constraint-reject-reason"
          rows="2"
          autofocus
          maxlength={MAX_CONSTRAINT_WHY_CHARS}
          placeholder="A sentence: a rejection needs a reason"
          bind:value={rejectReason}
          disabled={constraints.busy}></textarea>
      {/if}
    </div>
    <footer class="card-foot">
      {#if rejectingId === constraint.id}
        <p class="note">
          Rejected, it is given to no agent and leaves this page. The reason
          goes to the Event log.
        </p>
        <div class="buttons">
          <Button size="sm" variant="quiet" onclick={() => (rejectingId = "")}
            >Cancel</Button
          >
          <Button
            size="sm"
            variant="danger"
            loading={constraints.busy}
            disabled={blank(rejectReason)}
            onclick={() => void reject()}>Reject</Button
          >
        </div>
      {:else if rewordingId === constraint.id}
        <p class="note">{approvalNote(constraint)}</p>
        <div class="buttons">
          <Button size="sm" variant="quiet" onclick={() => (rewordingId = "")}
            >Cancel</Button
          >
          <Button
            size="sm"
            variant="primary"
            loading={constraints.busy}
            disabled={blank(rewordRule) ||
              tooLong(rewordRule, MAX_CONSTRAINT_RULE_CHARS)}
            onclick={() => void approveReworded()}
            >Approve with these words</Button
          >
        </div>
      {:else if duplicate !== null}
        <p class="note">Discarding drops it; the approved one stays.</p>
        <div class="buttons">
          <Button
            size="sm"
            variant="quiet"
            disabled={constraints.busy}
            onclick={() => approve(constraint)}>Approve anyway</Button
          >
          <Button
            size="sm"
            variant="primary"
            disabled={constraints.busy}
            onclick={() => discard(constraint)}>Discard duplicate</Button
          >
        </div>
      {:else}
        <p class="note">{approvalNote(constraint)}</p>
        <div class="buttons">
          <Button
            size="sm"
            variant="quiet"
            disabled={constraints.busy}
            onclick={() => startReject(constraint)}>Reject…</Button
          >
          <Button
            size="sm"
            disabled={constraints.busy}
            onclick={() => startReword(constraint)}>Edit and approve</Button
          >
          <Button
            size="sm"
            variant="primary"
            disabled={constraints.busy}
            onclick={() => approve(constraint)}>Approve</Button
          >
        </div>
      {/if}
    </footer>
  </section>
{/snippet}

<!-- The goals a planner agent paused for this rule (A26 S1), on top of it. -->
{#snippet pausedNow(constraint: ConstraintView)}
  {#each pausedBy(constraint.id) as goal (goal.goalId)}
    {@const place = goalPlace(goal.goalId)}
    <p class="paused" data-part="paused">
      <IconPause width="12" height="12" />
      <b>Paused now:</b>
      <a
        title={goal.title}
        href={pathOf(place)}
        onclick={(event) => follow(place, event)}>{goal.title}</a
      >
    </p>
  {/each}
{/snippet}

{#snippet approvedRow(constraint: ConstraintView)}
  <li
    class={[
      "rule",
      editingId === constraint.id && "editing",
      constraints.openId === constraint.id && "marked",
    ]}
    data-constraint={constraint.id}
  >
    {#if editingId === constraint.id}
      <label class="field-label first" for="constraint-edit-rule">Rule</label>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea
        id="constraint-edit-rule"
        class="prose"
        rows="2"
        autofocus
        maxlength={MAX_CONSTRAINT_RULE_CHARS}
        bind:value={editRule}
        disabled={constraints.busy}></textarea>
      <label class="field-label" for="constraint-edit-why">Why</label>
      <textarea
        id="constraint-edit-why"
        rows="1"
        maxlength={MAX_CONSTRAINT_WHY_CHARS}
        bind:value={editWhy}
        disabled={constraints.busy}></textarea>
      <div class="foot">
        <p class="note">
          {editNote(constraint)} The old wording goes to the Event log.
        </p>
        <div class="buttons">
          <Button size="sm" variant="quiet" onclick={() => (editingId = "")}
            >Cancel</Button
          >
          <Button
            size="sm"
            variant="primary"
            loading={constraints.busy}
            disabled={blank(editRule) ||
              tooLong(editRule, MAX_CONSTRAINT_RULE_CHARS) ||
              (editRule.trim() === constraint.rule &&
                whyOf(editWhy) === constraint.why)}
            onclick={() => void saveEdit()}>Save</Button
          >
        </div>
      </div>
    {:else}
      <div class="row">
        {@render chip(constraint.kind)}
        <div class="col">
          {@render pausedNow(constraint)}
          <p class="body">{constraint.rule}</p>
          {#if constraint.why !== null}
            <p class="why" data-part="why">Why: {constraint.why}</p>
          {/if}
          {@render provenance(constraint)}
          {#if blockedOpenId === constraint.id}
            {@render blockedList(constraint, true)}
          {/if}
        </div>
        <MenuButton
          label="Actions for this constraint"
          triggerClass="more"
          align="end"
          width={200}
          items={[
            { id: "edit", label: "Edit" },
            { id: "move", label: "Move to another node…" },
            { id: "retire", label: "Retire…" },
            { id: "delete", label: "Delete…" },
          ]}
          onpick={(id) => pickAction(id, constraint)}
        >
          {#snippet trigger()}<IconEllipsisH width="14" height="14" />{/snippet}
        </MenuButton>
      </div>
    {/if}
  </li>
{/snippet}

<div bind:this={page} class={["page", app.drawerHidden && "centered"]}>
  <div class="inner">
    <header class="head">
      <div class="titles">
        <h1>Constraints</h1>
        <p class="sub">
          Rules every agent on a node is given, and every agent below it. Policy
          rules narrow what may be tested; behavioural rules describe how the
          target behaves.
          {#if !empty}
            <button
              class="link"
              aria-expanded={guideOpen}
              onclick={() => (guideOpen = !guideOpen)}
              >How constraints reach agents</button
            >
          {/if}
        </p>
      </div>
      <div class="actions">
        {#if !empty && view !== undefined}
          <span class="search-wrap">
            <IconSearch class="search-icon" width="13" height="13" />
            <input
              class="search"
              type="search"
              aria-label="Search constraints"
              placeholder="Search constraints"
              bind:value={query}
            />
          </span>
        {/if}
        <Button
          size="page"
          variant="primary"
          disabled={view === undefined}
          onclick={() => openComposer()}
        >
          <IconPlus width="12" height="12" /> New constraint
        </Button>
      </div>
    </header>

    {#if moving === undefined}{@render refusal()}{/if}

    {#if view !== undefined && gone}
      <p class="quiet gone" role="status" data-part="gone">
        This constraint is no longer there.
      </p>
    {/if}

    {#if view === undefined}
      {#if constraints.readState === "failed"}
        <Button onclick={() => void constraints.load(app.viewTargetId)}
          >Try again</Button
        >
      {:else}
        <p class="quiet" role="status">Reading this target's constraints…</p>
      {/if}
    {:else}
      {#if composing}{@render composer()}{/if}

      {#if empty}
        {#if !composing}
          <section class="card first-card">
            <div>
              <h2>No constraints yet</h2>
              <p>
                Workers propose rules as they learn them, and you can write one
                yourself: a constraint you write is approved as you save it.
                {#if withButler > 0}{withButlerWords(withButler)}.{/if}
              </p>
            </div>
            <Button
              size="page"
              variant="primary"
              onclick={() => openComposer()}
            >
              <IconPlus width="12" height="12" /> New constraint
            </Button>
          </section>
        {/if}
        {@render guide()}
      {:else}
        {#if guideOpen}{@render guide()}{/if}

        <div class="tabs-row">
          <div class="tabs" role="tablist" aria-label="Constraints">
            <button
              role="tab"
              aria-selected={tab === "waiting"}
              class={["tab", tab === "waiting" && "on"]}
              onclick={() => (chosenTab = "waiting")}
              >Waiting for you <span class="n">{waiting.length}</span></button
            >
            <button
              role="tab"
              aria-selected={tab === "approved"}
              class={["tab", tab === "approved" && "on"]}
              onclick={() => (chosenTab = "approved")}
              >Approved <span class="n">{approvedCount}</span></button
            >
          </div>
          <span class="aside" data-part="aside">
            {#if tab === "waiting"}
              {#if waiting.length > 0}Oldest first · given to no agent until
                approved{/if}
            {:else}
              {withButlerWords(withButler)}
            {/if}
          </span>
        </div>

        {#if tab === "waiting"}
          {#if waiting.length === 0}
            <p class="quiet none">
              Nothing waits for you. A goal's butler judges its workers'
              behavioural proposals; every policy proposal comes here.
            </p>
          {:else if waitingShown.length === 0}
            <p class="quiet none">No waiting constraint matches “{query}”.</p>
          {:else}
            {#each waitingShown as constraint (constraint.id)}
              {@render waitingCard(constraint)}
            {/each}
          {/if}
        {:else if approvedCount === 0}
          <p class="quiet none">
            No approved constraint yet: agents on this target are told that none
            reaches them.
          </p>
        {:else if groupsShown.length === 0}
          <p class="quiet none">No approved constraint matches “{query}”.</p>
        {:else}
          {#each groupsShown as group (group.nodePath ?? "")}
            <h2 class="node" data-part="node">
              {#if group.nodePath === null}
                <span class="k">{WHOLE_TARGET_LABEL}</span>
                <span class="inherit"
                  >· given to every agent on {app.selected?.name ??
                    "this target"}</span
                >
              {:else}
                <span class="path mono" title={group.nodePath}
                  >{group.nodePath}</span
                >
                <!-- Said of every node, as an agent's own list says it of every node. -->
                <span class="inherit">· and everything under it</span>
              {/if}
            </h2>
            <ul class="list" aria-label={group.nodePath ?? WHOLE_TARGET_LABEL}>
              {#each group.constraints as constraint (constraint.id)}
                {@render approvedRow(constraint)}
              {/each}
            </ul>
          {/each}
        {/if}
      {/if}
    {/if}
  </div>
</div>

{#if moving !== undefined}
  <Modal
    title="Move this constraint?"
    width={520}
    onclose={() => (moving = undefined)}
  >
    {#snippet body()}
      <p class="quote">“{ruleStart(moving?.rule ?? "")}”</p>
      <label class="field-label" for="constraint-move-node">Move it to</label>
      <NodeField
        id="constraint-move-node"
        bind:value={moveNode}
        paths={nodePaths}
        disabled={constraints.busy}
      />
      <p class="dialog-copy">
        Agents on the new node and below are given it from now on, and agents
        only the old node reached no longer are. Workers running at either place
        are told.
      </p>
      {@render refusal()}
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (moving = undefined)}
        >Cancel</Button
      >
      <Button
        variant="primary"
        loading={constraints.busy}
        disabled={nodeOf(moveNode) === (moving?.nodePath ?? null)}
        onclick={() => void move()}>Move</Button
      >
    {/snippet}
  </Modal>
{/if}

{#if retiring !== undefined}
  {@const constraint = retiring}
  <Modal
    title="Retire this constraint?"
    width={520}
    onclose={() => (retiring = undefined)}
  >
    {#snippet body()}
      <p class="quote">
        “{ruleStart(constraint.rule)}” on {@render nodeName(
          constraint.nodePath,
        )}
      </p>
      <p class="dialog-copy">
        No agent is given it from now on, and workers running there are told it
        no longer applies.
      </p>
      {#if constraint.blocked.length > 0}
        <p class="dialog-copy">
          The next planning round is told that these intents, which ended
          blocked by it, can be explored again:
        </p>
        {@render blockedList(constraint, true)}
      {/if}
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (retiring = undefined)}
        >Cancel</Button
      >
      <Button
        variant="primary"
        loading={constraints.busy}
        onclick={() => void retire()}>Retire</Button
      >
    {/snippet}
  </Modal>
{/if}

{#if deleting !== undefined}
  {@const constraint = deleting}
  <Modal
    title="Delete this constraint?"
    width={520}
    onclose={() => (deleting = undefined)}
  >
    {#snippet body()}
      <p class="quote">
        “{ruleStart(constraint.rule)}” on {@render nodeName(
          constraint.nodePath,
        )}
      </p>
      <p class="dialog-copy">
        It is removed for good, and <strong>the planner is not told</strong>. No
        agent is given it from now on.
      </p>
      {#if constraint.blocked.length > 0}
        <p class="dialog-copy">
          <strong class="danger"
            >{intentsCount(constraint.blocked.length)} ended blocked by it.</strong
          >
          They stay closed: review them yourself, or retire the constraint instead
          and the planner reopens them.
        </p>
        {@render blockedList(constraint, false)}
        <label class="tick">
          <input type="checkbox" bind:checked={reviewTicked} />
          I will review the intents it blocked
        </label>
      {/if}
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (deleting = undefined)}
        >Cancel</Button
      >
      {#if constraint.blocked.length > 0}
        <Button
          onclick={() => {
            // In this order: `constraint` is read from `deleting`.
            retiring = constraint;
            deleting = undefined;
          }}>Retire instead</Button
        >
      {/if}
      <Button
        variant="danger"
        loading={constraints.busy}
        disabled={constraint.blocked.length > 0 && !reviewTicked}
        onclick={() => void remove()}
      >
        <IconTrash width="12" height="12" /> Delete
      </Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .page {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: auto;
    container-type: inline-size;
  }
  .inner {
    box-sizing: border-box;
    max-width: 928px;
    margin: 0 auto;
    padding: 28px 24px 56px;
  }

  .head {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    margin-bottom: 20px;
  }
  .titles {
    flex: 1;
    min-width: 0;
  }
  h1 {
    margin: 0 0 6px;
    font: 530 24px/32px var(--font-sans);
    letter-spacing: -0.01em;
    color: var(--text-base);
  }
  .sub {
    margin: 0;
    max-width: 640px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
  }
  .search-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .search-wrap :global(.search-icon) {
    position: absolute;
    left: 10px;
    color: var(--icon-muted);
    pointer-events: none;
  }
  .search {
    box-sizing: border-box;
    width: 200px;
    height: 34px;
    padding: 0 10px 0 30px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
  }
  .search::placeholder {
    color: var(--text-faint);
  }

  .link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  a {
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }

  .notice {
    margin-bottom: 16px;
  }
  .nearest {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin: 8px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .near {
    padding: 1px 8px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    color: var(--text-base);
    font: 400 11px/18px var(--font-mono);
    cursor: pointer;
  }
  .near:hover {
    border-color: var(--border-strong);
  }
  .quiet {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .none {
    margin: 24px 2px;
  }
  .card {
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }

  /* ── Empty state and the guide ─────────────────────────────────────────── */
  .first-card {
    display: flex;
    align-items: center;
    gap: 24px;
    padding: 18px 20px;
  }
  .first-card > div {
    flex: 1;
    min-width: 0;
  }
  .first-card h2 {
    margin: 0 0 4px;
    font: 530 14px/20px var(--font-sans);
    color: var(--text-base);
  }
  .first-card p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .guide {
    margin: 0 0 16px;
    padding: 14px 20px 16px;
    background: transparent;
  }
  .first-card + .guide {
    margin-top: 16px;
  }
  .guide h2 {
    margin: 0 0 8px;
    font: 530 13px/18px var(--font-sans);
    color: var(--text-base);
  }
  .guide ul {
    margin: 0;
    padding-left: 18px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .guide li + li {
    margin-top: 6px;
  }

  /* ── Tabs ──────────────────────────────────────────────────────────────── */
  .tabs-row {
    display: flex;
    align-items: flex-end;
    gap: 12px;
    margin-bottom: 14px;
    border-bottom: 1px solid var(--border-base);
  }
  .tabs {
    display: flex;
    gap: 4px;
  }
  .tab {
    margin-bottom: -1px;
    padding: 8px 10px;
    border: 0;
    border-bottom: 2px solid transparent;
    background: transparent;
    color: var(--text-muted);
    font: 530 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .tab:hover {
    color: var(--text-base);
  }
  .tab.on {
    border-bottom-color: var(--text-base);
    color: var(--text-base);
  }
  .n {
    margin-left: 4px;
    color: var(--text-faint);
    font: 500 11px/16px var(--font-mono);
  }
  .aside {
    margin-left: auto;
    padding-bottom: 8px;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
    text-align: right;
  }

  /* ── Kind chips ────────────────────────────────────────────────────────── */
  .chip {
    display: inline-block;
    flex: none;
    margin-top: 1px;
    padding: 0 7px;
    border: 1px solid;
    border-radius: 9px;
    font: 530 10px/18px var(--font-sans);
  }
  .chip.policy {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .chip.behavioural {
    border-color: var(--state-border-info);
    background: var(--state-bg-info);
    color: var(--state-fg-info);
  }

  /* ── Text boxes ────────────────────────────────────────────────────────── */
  textarea {
    display: block;
    box-sizing: border-box;
    width: 100%;
    padding: 8px 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
    resize: vertical;
    field-sizing: content;
    min-height: 36px;
  }
  /* What is typed here is what agents read: the same type as the rules in the list. */
  textarea.prose,
  .body {
    font: 400 13px/19px var(--font-sans);
  }
  textarea:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .field-label {
    display: block;
    margin: 12px 0 4px;
    color: var(--text-muted);
    font: 530 11px/16px var(--font-sans);
  }
  .field-label.first {
    margin-top: 0;
  }
  .optional {
    color: var(--text-faint);
    font-weight: 400;
  }
  .hint {
    margin: 6px 0 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .seg {
    display: inline-flex;
    overflow: hidden;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
  }
  .seg-item {
    padding: 5px 12px;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    cursor: pointer;
  }
  .seg-item.on {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .note {
    flex: 1;
    min-width: 200px;
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
    text-wrap: pretty;
  }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    flex-wrap: wrap;
    margin-top: 12px;
  }
  .buttons {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  .buttons :global(.label),
  .actions :global(.label) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }
  .compose {
    margin-bottom: 16px;
    padding: 14px 16px;
  }

  /* ── The approved list, by node ────────────────────────────────────────── */
  .node {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
    margin: 18px 0 6px;
    color: var(--text-muted);
    font: 500 12px/18px var(--font-mono);
  }
  .tabs-row + .node {
    margin-top: 0;
  }
  .node .k,
  .compare .k {
    color: var(--text-faint);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .node .path {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .inherit {
    flex: none;
    color: var(--text-faint);
    font: 400 11px/18px var(--font-sans);
  }
  .list {
    margin: 0;
    padding: 0;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
    list-style: none;
  }
  .rule {
    padding: 12px 14px;
  }
  .rule + .rule {
    border-top: 1px solid var(--border-muted);
  }
  .rule.editing {
    background: var(--bg-layer-02);
  }
  .row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .body {
    flex: 1;
    min-width: 0;
    margin: 0;
    color: var(--text-base);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .row :global(.more) {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 22px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .row :global(.more:hover),
  .row :global(.more[aria-expanded="true"]) {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  .col {
    flex: 1;
    min-width: 0;
  }
  .paused {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    margin: 0 0 4px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .paused :global(svg) {
    flex: none;
    color: var(--icon-base);
  }
  .paused b {
    flex: none;
    color: var(--text-base);
    font-weight: 500;
  }
  .paused a {
    overflow: hidden;
    color: inherit;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The one an address opened (A26, S11). */
  .rule.marked,
  .waiting.marked {
    border-radius: var(--radius-lg);
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .gone {
    margin: 0 0 16px;
  }
  .why {
    margin: 4px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .by {
    display: flex;
    align-items: baseline;
    gap: 2px 6px;
    flex-wrap: wrap;
    min-width: 0;
    margin: 6px 0 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  /* The operator's words a goal chat saved it from. */
  .said {
    margin: 2px 0 0;
    color: var(--text-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .by a,
  .proposed a,
  .facts a {
    color: var(--text-muted);
  }
  .by .blocked {
    color: var(--state-fg-danger);
  }
  .sep {
    color: var(--icon-faint);
  }
  /* A goal's title and an intent's question are sentences: one ellipsised line each, the
     whole text on hover. */
  .goal,
  .intent {
    display: inline-block;
    max-width: 220px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    vertical-align: bottom;
  }
  .intent,
  .ref {
    font-size: 11px;
  }
  .blocked-list {
    margin: 6px 0 0;
    padding-left: 18px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }

  /* ── A waiting card ────────────────────────────────────────────────────── */
  .waiting {
    margin-bottom: 12px;
  }
  .card-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-muted);
  }
  .card-head .where {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .proposed {
    display: flex;
    flex: none;
    align-items: baseline;
    gap: 6px;
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
  .card-body {
    padding: 12px 14px;
  }
  .facts {
    display: grid;
    grid-template-columns: 70px minmax(0, 1fr);
    gap: 4px 12px;
    margin: 10px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .facts dt {
    color: var(--text-faint);
    font: 600 10px/18px var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .facts dd {
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
  }
  .facts .by.inline {
    margin: 0;
    font: inherit;
  }
  .remark {
    margin: 10px 0 0;
    padding: 8px 10px;
    border-left: 2px solid var(--state-border-warning);
    background: color-mix(in srgb, var(--state-bg-warning) 45%, transparent);
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .butler-remark {
    display: block;
    margin-top: 2px;
    color: var(--text-muted);
  }
  .compare {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 10px;
    margin-top: 10px;
  }
  .compare > div {
    padding: 8px 10px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
  }
  .compare .k {
    margin: 0 0 4px;
  }
  .compare p {
    margin: 0;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .card-foot {
    display: flex;
    align-items: center;
    gap: 8px 16px;
    flex-wrap: wrap;
    padding: 10px 14px;
    border-top: 1px solid var(--border-muted);
  }

  /* ── Dialogs ───────────────────────────────────────────────────────────── */
  .quote {
    margin: 0 0 12px;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .dialog-copy {
    margin: 10px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .dialog-copy strong {
    color: var(--text-base);
    font-weight: 530;
  }
  .dialog-copy strong.danger {
    color: var(--state-fg-danger);
  }
  .tick {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-top: 12px;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .tick input {
    margin: 2px 0 0;
  }

  /* Tablet portrait: search and New constraint drop under the subtitle, a waiting card's
     head wraps, and the duplicate comparison stacks. */
  @container (max-width: 800px) {
    .head {
      flex-direction: column;
      gap: 12px;
    }
    .card-head {
      flex-wrap: wrap;
    }
    .proposed {
      flex: 1 1 100%;
    }
    .compare {
      grid-template-columns: minmax(0, 1fr);
    }
    .goal,
    .intent {
      max-width: 180px;
    }
  }
</style>
