<script lang="ts">
  import type { Snippet } from "svelte";

  import {
    resolvePill,
    suggestedFallback,
    type DefinitionAction,
  } from "../modelPill";
  /**
   * The goal settings sections (A9 H6, A10 T1): **one component for a goal's Settings tab and
   * Target settings › Goal defaults**, so the two never drift. The defaults page adds the Goal
   * agent section (`showGoalAgent`); a goal's tab does not have one — its goal agent's
   * harness, model and thinking are picked in the Chat tab's composer.
   *
   * **The draft is this form's.** It starts as a copy of `settings` (the parent re-keys the
   * form when the saved record changes), every control edits the copy, and nothing reaches
   * the server until Save. While the draft differs from the record a bar along the bottom
   * says so, with Discard and Save; the same validator the server runs
   * (`goalSettingsProblems`) says what would be refused before it is sent.
   *
   * **Honest about what runs.** The planner chain (each stage on its pill), intents per
   * round, approval, End as not met after and the goal agent's pill run today (goal-loop
   * slice 4a, goal port P3), and since goal port B1 (slice 6c) Plan automatically and Run at
   * most. The rest is stored with the record and applied by later slices; each such control
   * says so in one muted line rather than pretending.
   */
  import {
    GOAL_AGENT_DEFINITION_ID,
    MAX_CONCURRENT,
    MAX_HAND_OFF_COMPACTIONS,
    MAX_INTENTS_PER_ROUND,
    MAX_NOT_MET_ROUNDS,
    MIN_CONCURRENT,
    MIN_HAND_OFF_COMPACTIONS,
    MIN_INTENTS_PER_ROUND,
    MIN_NOT_MET_ROUNDS,
    WORKER_DEFINITION_ID,
    butlerPillFor,
    defaultModelPill,
    evaluatorPillFor,
    goalSettingsCheck,
    modelFamilyOf,
    problemsAt,
    realModelOf,
    type AgentDefinitionView,
    type GoalSettings,
    type HarnessInstanceView,
    type ModelPill,
    type SettingsProblem,
  } from "@bit/contracts";

  import ModelPillPicker from "./ModelPillPicker.svelte";
  import WorkerDefinitionPicker from "./WorkerDefinitionPicker.svelte";
  import Button from "./Button.svelte";
  import PlannerChainEditor from "./PlannerChainEditor.svelte";
  import type { SettingsRefusal } from "../goalSettings.svelte";

  let {
    settings,
    definitions,
    instances,
    editable,
    showGoalAgent = false,
    inYolo = false,
    briefingCeilingChars,
    saving,
    serverWarnings,
    refusal,
    saved,
    onsave,
    onreload,
    onedit,
    ondefinition,
    targetLimit,
    dirty = $bindable(false),
  }: {
    /** The record as last saved. */
    settings: GoalSettings;
    definitions: readonly AgentDefinitionView[];
    instances: readonly HarnessInstanceView[];
    editable: boolean;
    showGoalAgent?: boolean;
    /** The goal is in YOLO mode (round yolo1): the approval setting does not count now. */
    inYolo?: boolean;
    /** The server's configured ceiling on a rendered briefing, once read. */
    briefingCeilingChars: number | undefined;
    /**
     * The target's "Run at most (whole target)" (goal port W1), said under the goal's own, whose
     * number in the field it is given; absent where it is shown and set elsewhere on the page.
     */
    targetLimit?: Snippet<[number]> | undefined;
    saving: boolean;
    /** The server's warnings for {@link settings} (`warnings` on the view it answered). */
    serverWarnings?: readonly SettingsProblem[] | undefined;
    refusal: SettingsRefusal | undefined;
    saved: string;
    onsave: (next: GoalSettings) => Promise<boolean>;
    /** Reads the record again, dropping the draft: the answer to a stale save. */
    onreload: () => void;
    /** The draft changed: a stale refusal or a saved line is put away. */
    onedit: () => void;
    /** Whether the draft differs from the record. */
    dirty?: boolean;
    /**
     * Agent definitions… from an agent picker's menu: Target settings › Agents
     * (A9 H6, A10 T1). Absent: the menu offers neither.
     */
    ondefinition?: ((action: DefinitionAction) => void) | undefined;
  } = $props();

  const copy = (value: GoalSettings): GoalSettings =>
    JSON.parse(JSON.stringify(value)) as GoalSettings;

  // svelte-ignore state_referenced_locally
  let draft = $state<GoalSettings>(copy(settings));

  $effect(() => {
    dirty = JSON.stringify(draft) !== JSON.stringify(settings);
  });

  /**
   * What the record is checked against, as the server checks it: the definitions it may
   * name and this server's harnesses. While the harness list has not loaded, the pills are
   * left to the server rather than all flagged as unknown.
   */
  let catalogue = $derived(
    instances.length === 0 ? undefined : { definitions, instances },
  );
  /**
   * The one check, over the draft. On a goal's tab (no goal agent section) the goal agent is
   * left out: it is picked and checked in the Chat tab's composer, as the server's save of a
   * goal's settings leaves it out too. `warnings` (a harness that is down) never block Save.
   */
  let check = $derived(
    goalSettingsCheck(draft, catalogue, {
      goalAgent: showGoalAgent,
      // A pill naming an instance taken out of the configuration is kept with a warning
      // while it is unchanged from the saved record, as the server keeps it (D3).
      previous: settings,
    }),
  );
  let problems = $derived(check.problems);
  /** The butler names a harness or a model of its own; otherwise it follows the main agent. */
  let butlerOwn = $derived(
    draft.butler.pill.harness !== null || draft.butler.pill.model !== null,
  );
  /**
   * The triager would run on the model the default worker runs on (A15 S3): a check by the
   * model that made the claim adds little. A warning, never a block; compared against the
   * default worker only, since a goal's actual workers vary by intent.
   */
  const sameAsWorker = (
    pill: typeof draft.triager.pill,
    role: "triager" | "report_reviewer",
  ): boolean => {
    const check = resolvePill(pill, instances, role);
    const worker = resolvePill(draft.defaultWorker.pill, instances, "worker");
    return (
      check.model !== "" &&
      check.model === worker.model &&
      (check.instance?.instanceId ?? pill.harness) ===
        (worker.instance?.instanceId ?? draft.defaultWorker.pill.harness)
    );
  };
  let triagerSameModel = $derived(sameAsWorker(draft.triager.pill, "triager"));
  /**
   * The same warning for the report reviewer (findings loop F6b-2, A15 S3, as the brief
   * decides it): a review by the model that wrote the report adds little.
   */
  let reviewerSameModel = $derived(
    sameAsWorker(draft.reportReviewer.pill, "report_reviewer"),
  );
  /** The main agent's pill, and what it runs on now. */
  let mainPill = $derived(
    draft.plannerChain.at(-1)?.pill ?? defaultModelPill(),
  );
  let mainRuns = $derived(resolvePill(mainPill, instances, "main"));
  /** Where the evaluator runs while it names no harness and no model, as the server decides. */
  let evaluatorPill = $derived.by(() => {
    const real = realModelOf(mainRuns.instance?.models ?? [], mainRuns.model);
    return evaluatorPillFor(
      draft.mainEvaluator.pill,
      instances,
      real === undefined ? undefined : modelFamilyOf(real),
    );
  });
  /** The harness a fallback shares with the agent it stands in for, or "" (YOLO design §2). */
  const shared = (
    fallback: ModelPill | undefined,
    first: typeof mainRuns,
  ): string => {
    if (fallback === undefined) return "";
    const own = resolvePill(fallback, instances, "main").instance;
    return own !== undefined && own.instanceId === first.instance?.instanceId
      ? own.displayName
      : "";
  };
  /** One harness for both is allowed; what it costs is said. */
  let sharedHarness = $derived(
    shared(draft.fallbackMain ?? undefined, mainRuns),
  );
  /** The same for the fallback worker, over the default worker (round workerfb1). */
  let workerRuns = $derived(
    resolvePill(draft.defaultWorker.pill, instances, "worker"),
  );
  let sharedWorkerHarness = $derived(
    shared(draft.fallbackWorker?.pill, workerRuns),
  );
  let workerEvaluatorPill = $derived.by(() => {
    const real = realModelOf(
      workerRuns.instance?.models ?? [],
      workerRuns.model,
    );
    return evaluatorPillFor(
      draft.workerEvaluator.pill,
      instances,
      real === undefined ? undefined : modelFamilyOf(real),
    );
  });
  /**
   * The warnings to show. **One source**: the server's, which knows whether each harness is
   * ready right now, for the record it answered with; the form's own only for a draft that
   * differs from that record, where the server has not looked yet.
   */
  let warnings = $derived(
    serverWarnings !== undefined &&
      JSON.stringify(draft) === JSON.stringify(settings)
      ? serverWarnings
      : check.warnings,
  );
  /** The draft a refused save sent, so the server's problems show only while it stands. */
  let submitted = $state("");
  let serverProblems = $derived(
    refusal !== undefined && submitted === JSON.stringify(draft)
      ? refusal.problems
      : [],
  );
  /** Every problem to mark: the form's own, and the server's for the draft it refused. */
  let marked = $derived([
    ...problems,
    ...serverProblems.filter(
      (each) =>
        !problems.some(
          (own) => own.path === each.path && own.message === each.message,
        ),
    ),
  ]);
  /** The sentences for one field, shown next to it. */
  const at = (path: string): readonly string[] => problemsAt(marked, path);
  /** The warnings for one field. */
  const warnedAt = (path: string): readonly string[] =>
    problemsAt(warnings, path);
  /** Whether this page draws a field for a path, so a problem there is marked on it. */
  const placed = (path: string): boolean =>
    path === "plannerChain" ||
    path.startsWith("plannerChain.") ||
    path === "intentsPerRound" ||
    path === "endAsNotMetAfter" ||
    path === "maxConcurrent" ||
    path.startsWith("defaultWorker") ||
    path.startsWith("triager") ||
    path.startsWith("reportReviewer") ||
    path.startsWith("butler") ||
    path === "fallbackMain" ||
    path.startsWith("mainEvaluator") ||
    path.startsWith("fallbackWorker") ||
    path.startsWith("workerEvaluator") ||
    path.startsWith("compaction") ||
    (showGoalAgent && path === "goalAgent");
  /**
   * The problems this page has no field for. The footer never counts a problem it does not
   * show: these are listed there in words instead of "marked above".
   */
  let unplaced = $derived(problems.filter((each) => !placed(each.path)));
  /**
   * The footer's sentence: never counts a problem the page does not mark. Problems with a
   * field are "marked above"; those without one are said in words; both are said when both
   * exist.
   */
  let footer = $derived.by(() => {
    const marked = problems.length - unplaced.length;
    const words = unplaced.map((each) => each.message).join(" ");
    if (unplaced.length === 0) {
      return problems.length === 1
        ? "One thing to fix before saving: it is marked above."
        : `${String(problems.length)} things to fix before saving: each is marked above.`;
    }
    if (marked === 0) return words;
    return `${String(problems.length)} things to fix: ${
      marked === 1 ? "one is" : `${String(marked)} are`
    } marked above; ${unplaced.length === 1 ? "the other is" : "the others are"}: ${words}`;
  });

  function edit(next: Partial<GoalSettings>): void {
    draft = { ...draft, ...next };
    onedit();
  }

  async function save(): Promise<void> {
    if (problems.length > 0) return;
    submitted = JSON.stringify(draft);
    await onsave(copy(draft));
  }

  function discard(): void {
    draft = copy(settings);
    onedit();
  }

  /** "320,000": the ceiling as the designs write it. */
  let ceiling = $derived(
    briefingCeilingChars === undefined
      ? undefined
      : briefingCeilingChars.toLocaleString("en-US"),
  );
</script>

{#snippet later()}
  <span class="later">Saved now; applied from a later release.</span>
{/snippet}

{#snippet fieldProblems(path: string)}
  {#each at(path) as message (message)}
    <p class="field-problem" role="alert">{message}</p>
  {/each}
  {#each warnedAt(path) as message (message)}
    <p class="field-warning" role="status">{message}</p>
  {/each}
{/snippet}

<!--
  A switch. `label` is its visible words; a switch with none beside it (the field's own
  heading says what it is) names that heading with `labelledby`, so no switch is nameless.
-->
{#snippet toggle(
  label: string,
  checked: boolean,
  onflip: (next: boolean) => void,
  id: string,
  labelledby?: string,
)}
  <label class="switch" for={id}>
    <input
      {id}
      type="checkbox"
      role="switch"
      {checked}
      disabled={!editable}
      aria-labelledby={labelledby}
      onchange={(event) => onflip(event.currentTarget.checked)}
    />
    <span class="track" aria-hidden="true"></span>
    {#if label !== ""}<span class="switch-label">{label}</span>{/if}
  </label>
{/snippet}

{#snippet intentsField()}
  <div class="field">
    <div class="about">
      <h3>
        <label for="settings-intents-per-round">Intents per round</label>
      </h3>
      <p>How many intents the main agent may promote from one round.</p>
    </div>
    <div class="control">
      <input
        id="settings-intents-per-round"
        class="number"
        type="number"
        min={MIN_INTENTS_PER_ROUND}
        max={MAX_INTENTS_PER_ROUND}
        step="1"
        disabled={!editable}
        value={draft.intentsPerRound}
        oninput={(event) =>
          edit({ intentsPerRound: event.currentTarget.valueAsNumber })}
      />
      {@render fieldProblems("intentsPerRound")}
    </div>
  </div>
{/snippet}

{#snippet approvalField()}
  <div class="field">
    <div class="about">
      <h3 id="settings-require-approval-name">New intents need my approval</h3>
      <p>
        On: every promoted intent arrives as Proposed and waits for Approve.
        Off: they arrive Open — except any the main agent flags as needing
        approval.
      </p>
      {#if inYolo}
        <p data-part="yolo-approval">
          Off for as long as YOLO mode is on. What is set here counts again once
          you turn it off.
        </p>
      {/if}
    </div>
    <div class="control">
      {@render toggle(
        "",
        draft.requireApproval,
        (next) => edit({ requireApproval: next }),
        "settings-require-approval",
        "settings-require-approval-name",
      )}
    </div>
  </div>
{/snippet}

{#snippet notMetField()}
  <div class="field">
    <div class="about">
      <h3><label for="settings-not-met-after">End as not met</label></h3>
      {#if showGoalAgent}
        <!-- T1's single line; its quota clause is left out: quotas are not built. -->
        <p>Rounds in which the whole chain found nothing new.</p>
      {:else}
        <p>
          Nothing new: no stage drafted an intent, the main agent said there is
          no useful next action, and no observation arrived since the previous
          such round.
        </p>
      {/if}
    </div>
    <div class="control inline">
      <span class="unit">after</span>
      <input
        id="settings-not-met-after"
        class="number"
        type="number"
        min={MIN_NOT_MET_ROUNDS}
        max={MAX_NOT_MET_ROUNDS}
        step="1"
        disabled={!editable}
        value={draft.endAsNotMetAfter}
        oninput={(event) =>
          edit({ endAsNotMetAfter: event.currentTarget.valueAsNumber })}
      />
      <span class="unit"
        >rounds in a row where the whole chain finds nothing new</span
      >
      {@render fieldProblems("endAsNotMetAfter")}
    </div>
  </div>
{/snippet}

<div class="form">
  {#if showGoalAgent}
    <section aria-labelledby="settings-goal-agent">
      <h2 id="settings-goal-agent">Goal agent</h2>
      <div class="field">
        <div class="about">
          <h3>Harness, model and thinking</h3>
          <p>Preselected in a new goal's chat; each goal changes it there.</p>
        </div>
        <div class="control pills">
          <span class="definition">{GOAL_AGENT_DEFINITION_ID}</span>
          <ModelPillPicker
            value={draft.goalAgent}
            {instances}
            disabled={!editable}
            role="goal"
            label="Goal agent harness, model and thinking"
            subject="The goal agent"
            onchange={(next) => edit({ goalAgent: next })}
          />
          {@render fieldProblems("goalAgent")}
        </div>
      </div>
    </section>
  {/if}

  <section aria-labelledby="settings-planner">
    <h2 id="settings-planner">Planner</h2>
    <!-- The stage before the chain (surface tree ST3b-1): its definition and its pill. -->
    <div class="field" data-field="butler">
      <div class="about">
        <h3>Butler</h3>
        <p>
          Runs before the chain, in a session of its own, only when a worker of
          the goal is running or a note of yours is unresolved: it steers or
          stops a worker going astray and resolves housekeeping notes. A round
          with neither skips it. A change applies from the next round.
        </p>
      </div>
      <div class="control pills">
        <WorkerDefinitionPicker
          value={draft.butler.definitionId}
          {definitions}
          disabled={!editable}
          role="butler"
          label="Butler definition"
          {ondefinition}
          onchange={(definitionId) =>
            edit({ butler: { ...draft.butler, definitionId } })}
        />
        <ModelPillPicker
          value={draft.butler.pill}
          {instances}
          disabled={!editable}
          role="butler"
          label="Butler harness, model and thinking"
          subject="The butler"
          note="Saved with these settings; it applies from the next round."
          inherit={{ pill: butlerPillFor(draft), from: "the main agent" }}
          onchange={(next) => edit({ butler: { ...draft.butler, pill: next } })}
        />
        {#if butlerOwn}
          {#if editable}
            <button
              type="button"
              class="follow"
              title="Clears the butler's own harness and model, so it runs on whatever the main agent runs on."
              onclick={() =>
                edit({
                  butler: {
                    ...draft.butler,
                    pill: { harness: null, model: null, thinking: null },
                  },
                })}>Use the main agent's</button
            >
          {/if}
        {:else}
          <span class="follows" data-butler="follows"
            >Same as the main agent</span
          >
        {/if}
        {@render fieldProblems("butler")}
      </div>
    </div>

    <div class="chain-field">
      <div class="chain-head">
        <h3>Planner chain</h3>
        {#if showGoalAgent}
          <!-- T1: the defaults are copied, so the chain applies to goals made after. -->
          <span class="applies">New goals copy this chain</span>
        {:else}
          <span class="applies">
            Applies from the next round · a running round keeps the chain it
            started with
          </span>
        {/if}
      </div>
      <p class="chain-about">
        {#if showGoalAgent}
          Each round runs these agents in order. Each starts a fresh session,
          reads the drafts and suggestions of every earlier stage, and saves its
          own. The main agent closes the round and promotes it.
        {:else}
          Each round runs these agents in order. Each starts a fresh session and
          gets the briefing plus every earlier stage's drafts. The main agent
          closes the round and promotes it.
        {/if}
      </p>
      {#each marked.filter((each) => each.path === "plannerChain") as problem (problem.message)}
        <p class="field-problem" role="alert">{problem.message}</p>
      {/each}
      <PlannerChainEditor
        chain={draft.plannerChain}
        {definitions}
        {instances}
        {editable}
        problems={marked}
        {warnings}
        onchange={(next) => edit({ plannerChain: [...next] })}
        {ondefinition}
      />
    </div>

    <!-- A second main agent for what the first refuses, and who says so (round fallback1). -->
    <div class="field" data-field="fallback-main">
      <div class="about">
        <h3 id="settings-fallback-main-name">Fallback main agent</h3>
        <p>
          Plans the round again when the main agent was refused: a safety filter
          stopped it, its model declined a part, or it failed. It must run a
          model of another family. A change applies from the next round.
        </p>
        {#if draft.fallbackMain === null}
          <p class="applies">
            Off: a round whose main agent is refused ends there.
          </p>
        {/if}
      </div>
      <div class="control pills">
        {@render toggle(
          "",
          draft.fallbackMain !== null,
          (next) =>
            edit({
              fallbackMain: next
                ? (settings.fallbackMain ??
                  suggestedFallback(mainPill, instances))
                : null,
            }),
          "settings-fallback-main",
          "settings-fallback-main-name",
        )}
        {#if draft.fallbackMain !== null}
          <ModelPillPicker
            value={draft.fallbackMain}
            {instances}
            disabled={!editable}
            role="main"
            label="Fallback main agent harness, model and thinking"
            subject="The fallback main agent"
            note="Saved with these settings; it applies from the next round."
            onchange={(next) => edit({ fallbackMain: next })}
          />
          {#if sharedHarness !== ""}
            <p class="field-warning" role="status">
              Both run on {sharedHarness}: when it is down, neither can plan.
            </p>
          {/if}
        {/if}
        {@render fieldProblems("fallbackMain")}
      </div>
    </div>
    {#if draft.fallbackMain !== null}
      <div class="field" data-field="main-evaluator">
        <div class="about">
          <h3>Main agent evaluator</h3>
          <p>
            Reads the main agent's whole transcript after every round and says
            whether its model refused anything. Only then does the fallback run.
          </p>
        </div>
        <div class="control pills">
          <WorkerDefinitionPicker
            value={draft.mainEvaluator.definitionId}
            {definitions}
            disabled={!editable}
            role="main_evaluator"
            label="Main agent evaluator definition"
            {ondefinition}
            onchange={(definitionId) =>
              edit({ mainEvaluator: { ...draft.mainEvaluator, definitionId } })}
          />
          <ModelPillPicker
            value={draft.mainEvaluator.pill}
            {instances}
            disabled={!editable}
            role="main_evaluator"
            label="Main agent evaluator harness, model and thinking"
            subject="The evaluator"
            note="Saved with these settings; it applies from the next round."
            inherit={{
              pill: evaluatorPill,
              from: "bit's default for it, a fast model of another family than the main agent's where there is one",
            }}
            onchange={(next) =>
              edit({ mainEvaluator: { ...draft.mainEvaluator, pill: next } })}
          />
          {@render fieldProblems("mainEvaluator")}
        </div>
      </div>
    {/if}

    {#if showGoalAgent}
      <!-- T1's order: the chain, End as not met, then the round's own numbers. -->
      {@render notMetField()}
      {@render intentsField()}
      {@render approvalField()}
    {:else}
      <!-- H6's order. -->
      {@render intentsField()}
      {@render approvalField()}
      {@render notMetField()}
    {/if}
  </section>

  <section aria-labelledby="settings-workers">
    <h2 id="settings-workers">Workers</h2>
    <div class="field">
      <div class="about">
        <h3>Default worker</h3>
        <p>
          Used only when the main agent does not choose a worker for an intent.
          {#if !showGoalAgent}A change applies to every worker that has not
            started yet.{/if}
        </p>
      </div>
      <div class="control pills">
        <!-- The worker definition it runs as (slice 5b): bit's or a custom worker. -->
        <WorkerDefinitionPicker
          value={draft.defaultWorker.definitionId}
          {definitions}
          disabled={!editable}
          label="Default worker definition"
          {ondefinition}
          onchange={(definitionId) =>
            edit({ defaultWorker: { ...draft.defaultWorker, definitionId } })}
        />
        <ModelPillPicker
          value={draft.defaultWorker.pill}
          {instances}
          disabled={!editable}
          role="worker"
          label="Default worker harness, model and thinking"
          subject="A worker"
          onchange={(next) =>
            edit({ defaultWorker: { ...draft.defaultWorker, pill: next } })}
        />
        {@render fieldProblems("defaultWorker")}
      </div>
    </div>
    <!-- The last worker of every intent, for what the others refuse, and who says so (round
         workerfb1). -->
    <div class="field" data-field="fallback-worker">
      <div class="about">
        <h3 id="settings-fallback-worker-name">Fallback worker</h3>
        <p>
          The last worker of every intent. It runs only when no worker before it
          gave a real answer: a safety filter stopped it, its model declined a
          part, it failed or its result was inconclusive. If it then answers no,
          that settles the intent as Negative. It must run a model of another
          family than the default worker's.
          {#if !showGoalAgent}A change applies to every intent whose fallback
            has not run yet.{/if}
        </p>
        {#if draft.fallbackWorker === null}
          <p class="applies">
            Off: an intent whose workers were all refused waits for you.
          </p>
        {/if}
      </div>
      <div class="control pills">
        {@render toggle(
          "",
          draft.fallbackWorker !== null,
          (next) =>
            edit({
              fallbackWorker: next
                ? (settings.fallbackWorker ?? {
                    definitionId: WORKER_DEFINITION_ID,
                    pill: suggestedFallback(
                      draft.defaultWorker.pill,
                      instances,
                    ),
                  })
                : null,
            }),
          "settings-fallback-worker",
          "settings-fallback-worker-name",
        )}
        {#if draft.fallbackWorker !== null}
          {@const fallback = draft.fallbackWorker}
          <WorkerDefinitionPicker
            value={fallback.definitionId}
            {definitions}
            disabled={!editable}
            label="Fallback worker definition"
            {ondefinition}
            onchange={(definitionId) =>
              edit({ fallbackWorker: { ...fallback, definitionId } })}
          />
          <ModelPillPicker
            value={fallback.pill}
            {instances}
            disabled={!editable}
            role="worker"
            label="Fallback worker harness, model and thinking"
            subject="The fallback worker"
            onchange={(next) =>
              edit({ fallbackWorker: { ...fallback, pill: next } })}
          />
          {#if sharedWorkerHarness !== ""}
            <p class="field-warning" role="status">
              Both run on {sharedWorkerHarness}: when it is down, neither can
              test.
            </p>
          {/if}
        {/if}
        {@render fieldProblems("fallbackWorker")}
      </div>
    </div>
    {#if draft.fallbackWorker !== null}
      <div class="field" data-field="worker-evaluator">
        <div class="about">
          <h3>Worker evaluator</h3>
          <p>
            Reads the whole transcript of every worker that ended without a
            positive and says whether its model refused anything. A refused
            worker's result does not count.
          </p>
        </div>
        <div class="control pills">
          <WorkerDefinitionPicker
            value={draft.workerEvaluator.definitionId}
            {definitions}
            disabled={!editable}
            role="worker_evaluator"
            label="Worker evaluator definition"
            {ondefinition}
            onchange={(definitionId) =>
              edit({
                workerEvaluator: { ...draft.workerEvaluator, definitionId },
              })}
          />
          <ModelPillPicker
            value={draft.workerEvaluator.pill}
            {instances}
            disabled={!editable}
            role="worker_evaluator"
            label="Worker evaluator harness, model and thinking"
            subject="The evaluator"
            inherit={{
              pill: workerEvaluatorPill,
              from: "bit's default for it, a fast model of another family than the worker's where there is one",
            }}
            onchange={(next) =>
              edit({
                workerEvaluator: { ...draft.workerEvaluator, pill: next },
              })}
          />
          {@render fieldProblems("workerEvaluator")}
        </div>
      </div>
    {/if}
    <!-- What bit does when a harness compacts a session (findings loop PC). -->
    <div class="field">
      <div class="about">
        <h3 id="settings-compaction-resend-name">
          Re-send state after a compaction
        </h3>
        <p>
          When a harness compacts a session, bit sends it again what it must not
          lose: a worker its intent's exact question, how it ends and what is
          contested; the goal agent the approved facts.
        </p>
        <p class="applies">
          Off: nothing is re-sent. An attempt keeps the setting it started with.
        </p>
      </div>
      <div class="control">
        {@render toggle(
          "",
          draft.compaction.resendState,
          (next) =>
            edit({ compaction: { ...draft.compaction, resendState: next } }),
          "settings-compaction-resend",
          "settings-compaction-resend-name",
        )}
      </div>
    </div>
    <div class="field">
      <div class="about">
        <h3>
          <label for="settings-compaction-hand-off">Hand off after</label>
        </h3>
        <p>
          After this many compactions bit asks a worker to end its attempt with
          a handoff summary, so the next worker starts in a fresh session. One
          still running at its next compaction is wound down. A request its
          session has not read yet is repeated at the next two compactions; at
          the third compaction after this number bit winds the attempt down
          whether or not the request was read.
        </p>
      </div>
      <div class="control inline">
        <input
          id="settings-compaction-hand-off"
          class="number"
          type="number"
          min={MIN_HAND_OFF_COMPACTIONS}
          max={MAX_HAND_OFF_COMPACTIONS}
          step="1"
          disabled={!editable}
          value={draft.compaction.handOffAfter}
          oninput={(event) =>
            edit({
              compaction: {
                ...draft.compaction,
                handOffAfter: event.currentTarget.valueAsNumber,
              },
            })}
        />
        <span class="unit">compactions of an attempt's session</span>
        {@render fieldProblems("compaction.handOffAfter")}
      </div>
    </div>
  </section>

  <!-- The agents that check a worker's submission (findings loop F4, F6b; A15 S1–S3). -->
  <section aria-labelledby="settings-triage">
    <h2 id="settings-triage">Triage and review</h2>
    <p class="section-note" data-part="triage-note">
      Every positive is checked before it counts. Both run inside the worker's
      submission, each in a fresh session. By default both use the highest Haiku
      model available, else the highest GLM Flash, else the first model of your
      first instance.
      {#if !showGoalAgent}
        <!-- A15 S2: when a change applies, said once under the heading. Goal defaults
             (S1) are copied into new goals, so there is nothing running to say it of. -->
        Applies to the next submission; one being checked keeps the agents it started
        with.
      {/if}
    </p>
    <div class="field">
      <div class="about">
        <h3>Triager</h3>
        <p>
          Checks a worker's positive against the requests it cites, while the
          worker waits. It can dismiss a claim with its reason, up to three
          times.
        </p>
      </div>
      <div class="control pills">
        <WorkerDefinitionPicker
          value={draft.triager.definitionId}
          {definitions}
          disabled={!editable}
          role="triager"
          label="Triager definition"
          {ondefinition}
          onchange={(definitionId) =>
            edit({ triager: { ...draft.triager, definitionId } })}
        />
        <ModelPillPicker
          value={draft.triager.pill}
          {instances}
          disabled={!editable}
          role="triager"
          label="Triager harness, model and thinking"
          subject="The triager"
          note="Saved with these settings; it applies to the next positive a worker records."
          warning={triagerSameModel}
          onchange={(next) =>
            edit({ triager: { ...draft.triager, pill: next } })}
        />
        {@render fieldProblems("triager")}
      </div>
      {#if triagerSameModel}
        <p class="field-warning row-warning" role="status">
          Same model as the default worker — a check by the model that made the
          claim adds little.
        </p>
      {/if}
    </div>
    <!-- The agent that reviews a worker's report (findings loop F6b-1). -->
    <div class="field" data-field="report-reviewer">
      <div class="about">
        <h3>Report reviewer</h3>
        <p>
          Checks every claim in a finding report against the proofs. It never
          edits the report: it returns it to the worker with what is missing.
        </p>
      </div>
      <div class="control pills">
        <WorkerDefinitionPicker
          value={draft.reportReviewer.definitionId}
          {definitions}
          disabled={!editable}
          role="report_reviewer"
          label="Report reviewer definition"
          {ondefinition}
          onchange={(definitionId) =>
            edit({
              reportReviewer: { ...draft.reportReviewer, definitionId },
            })}
        />
        <ModelPillPicker
          value={draft.reportReviewer.pill}
          {instances}
          disabled={!editable}
          role="report_reviewer"
          label="Report reviewer harness, model and thinking"
          subject="The report reviewer"
          note="Saved with these settings; it applies to the next review run."
          warning={reviewerSameModel}
          onchange={(next) =>
            edit({ reportReviewer: { ...draft.reportReviewer, pill: next } })}
        />
        {@render fieldProblems("reportReviewer")}
      </div>
      {#if reviewerSameModel}
        <p
          class="field-warning row-warning"
          role="status"
          data-warning="reviewer-same-model"
        >
          Same model as the default worker — a review by the model that wrote
          the report adds little.
        </p>
      {/if}
    </div>
  </section>

  <section aria-labelledby="settings-briefing">
    <h2 id="settings-briefing">Briefing</h2>
    <div class="field">
      <div class="about">
        <h3>Include in the briefing</h3>
        <p>
          What every stage of each round is given. Ceiling
          <span class="ceiling">{ceiling ?? "—"}</span> characters · set by the server.
          A briefing over it is refused, never cut.
        </p>
        {@render later()}
      </div>
      <div class="control stack">
        {@render toggle(
          "Observations",
          draft.briefing.observations,
          (next) =>
            edit({ briefing: { ...draft.briefing, observations: next } }),
          "settings-briefing-observations",
        )}
        {@render toggle(
          "Completed and rejected intents, with their conditions",
          draft.briefing.closedIntents,
          (next) =>
            edit({ briefing: { ...draft.briefing, closedIntents: next } }),
          "settings-briefing-closed",
        )}
        {@render toggle(
          "Summaries of every worker attempt",
          draft.briefing.attemptSummaries,
          (next) =>
            edit({ briefing: { ...draft.briefing, attemptSummaries: next } }),
          "settings-briefing-attempts",
        )}
      </div>
    </div>
  </section>

  <section aria-labelledby="settings-running">
    <h2 id="settings-running">While the goal is running</h2>
    <div class="field">
      <div class="about">
        <h3 id="settings-plan-automatically-name">Plan automatically</h3>
        <p>
          Start a planner round when an intent settles and ten minutes after the
          last one, and start open intents by themselves.
        </p>
        <p class="plan-auto-off">
          Off: open intents wait for your Run, and End as not met never counts.
        </p>
      </div>
      <div class="control">
        {@render toggle(
          "",
          draft.planAutomatically,
          (next) => edit({ planAutomatically: next }),
          "settings-plan-automatically",
          "settings-plan-automatically-name",
        )}
      </div>
    </div>
    <div class="field">
      <div class="about">
        <h3><label for="settings-max-concurrent">Run at most</label></h3>
        <p>
          With Plan automatically on, open intents start by themselves, in the
          order the planner set, or else oldest first; this caps how many run at
          the same time. Pause stops new rounds and attempts; Resume lets them
          start again.
        </p>
      </div>
      <div class="control inline">
        <input
          id="settings-max-concurrent"
          class="number"
          type="number"
          min={MIN_CONCURRENT}
          max={MAX_CONCURRENT}
          step="1"
          disabled={!editable}
          value={draft.maxConcurrent}
          oninput={(event) =>
            edit({ maxConcurrent: event.currentTarget.valueAsNumber })}
        />
        <span class="unit">intents at once</span>
        {@render targetLimit?.(draft.maxConcurrent)}
        {@render fieldProblems("maxConcurrent")}
      </div>
    </div>
  </section>
</div>

{#if dirty || refusal !== undefined || saved !== ""}
  <div class="bar" role="region" aria-label="Unsaved settings">
    {#if refusal !== undefined}
      <p class="refusal" role="alert" title={refusal.detail}>
        {refusal.detail}
      </p>
      {#if refusal.stale}
        <Button size="sm" variant="outline" onclick={onreload}>Reload</Button>
      {/if}
    {:else if problems.length > 0}
      <!-- A problem with no field on this page is said here, in words. -->
      <p class="refusal" role={unplaced.length > 0 ? "alert" : undefined}>
        {footer}
      </p>
    {:else if dirty}
      <p class="status">Unsaved changes</p>
    {:else}
      <p class="status" role="status">{saved}</p>
    {/if}
    <span class="grow"></span>
    {#if dirty}
      <Button size="sm" variant="quiet" disabled={saving} onclick={discard}>
        Discard
      </Button>
      <Button
        size="sm"
        variant="primary"
        loading={saving}
        disabled={problems.length > 0 || !editable}
        onclick={() => void save()}
      >
        {saving ? "Saving…" : "Save"}
      </Button>
    {/if}
  </div>
{/if}

<style>
  .form {
    display: flex;
    flex-direction: column;
    max-width: 900px;
    padding-bottom: 24px;
    /* Rows stack when the form is narrow (ST3c, item 18), whatever the window: at 768 px
       Target settings leaves the form about 270 px beside the rail and its own nav. */
    container: settings-form / inline-size;
  }
  section {
    padding: 20px 0 4px;
    border-top: 1px solid var(--border-muted);
  }
  section:first-child {
    border-top: 0;
    padding-top: 4px;
  }
  h2 {
    margin: 0 0 16px;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  h3 {
    margin: 0;
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .field {
    display: grid;
    grid-template-columns: 248px minmax(0, 1fr);
    gap: 16px;
    align-items: start;
    padding: 14px 0;
    border-top: 1px solid var(--border-muted);
  }
  .chain-field + .field,
  h2 + .field,
  .section-note + .field {
    border-top: 0;
  }
  .section-note {
    max-width: 720px;
    margin: -8px 0 4px;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  /* Too narrow for the 248 px label column: the label above its controls. */
  @container settings-form (max-width: 560px) {
    .field {
      grid-template-columns: minmax(0, 1fr);
      gap: 10px;
    }
  }
  .about {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .about p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .later,
  .applies {
    color: var(--text-faint);
    font: 400 11px/15px var(--font-sans);
  }
  /* The butler's pill follows the main agent's: said beside it, in the same quiet words. */
  .follows {
    align-self: center;
    color: var(--text-faint);
    font: 400 11px/15px var(--font-sans);
  }
  .follow {
    align-self: center;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: 400 11px/15px var(--font-sans);
    text-decoration: underline;
    cursor: pointer;
  }
  .follow:hover {
    color: var(--text-base);
  }
  .follow:focus-visible {
    outline: 2px solid var(--border-focus, currentColor);
    outline-offset: 2px;
  }
  .control {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    min-height: 28px;
    min-width: 0;
  }
  .control.stack {
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }
  .control.inline {
    flex-wrap: wrap;
  }
  .control.pills {
    flex-wrap: wrap;
    gap: 8px;
  }
  .definition {
    display: inline-flex;
    align-items: center;
    height: 28px;
    padding: 0 9px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    color: var(--text-muted);
    font: 400 12px/1 var(--font-mono);
    white-space: nowrap;
  }
  .ceiling {
    font-family: var(--font-mono);
  }
  .field-warning {
    flex-basis: 100%;
    margin: 4px 0 0;
    color: var(--state-fg-warning);
    font: 400 12px/16px var(--font-sans);
  }
  /* A warning about the whole field: across both columns of its row, at any width. */
  .row-warning {
    grid-column: 1 / -1;
    margin: 0;
  }
  .field-problem {
    flex-basis: 100%;
    margin: 4px 0 0;
    color: var(--state-fg-danger);
    font: 400 12px/16px var(--font-sans);
  }
  .chain-field {
    padding-bottom: 14px;
  }
  .chain-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 16px;
  }
  .chain-about {
    max-width: 640px;
    margin: 4px 0 12px;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .number {
    width: 80px;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 13px/1 var(--font-mono);
  }
  .number:disabled {
    opacity: 0.6;
  }
  .unit {
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .switch {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 10px;
    cursor: pointer;
  }
  .switch input {
    position: absolute;
    opacity: 0;
    width: 1px;
    height: 1px;
  }
  .track {
    position: relative;
    flex: none;
    width: 34px;
    height: 20px;
    border-radius: 10px;
    background: var(--bg-layer-03);
    transition: background var(--dur-hover) ease-out;
  }
  .track::after {
    content: "";
    position: absolute;
    top: 3px;
    left: 3px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--text-muted);
    transition: transform var(--dur-hover) ease-out;
  }
  .switch input:checked + .track {
    background: var(--bg-inverse);
  }
  .switch input:checked + .track::after {
    transform: translateX(14px);
    background: var(--text-inverse);
  }
  .switch input:focus-visible + .track {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .switch input:disabled + .track {
    opacity: 0.5;
  }
  .switch-label {
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
  }
  /* Every bottom bar in a screen is 41px tall (the brief's App shell). */
  .bar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 41px;
    margin: 0 calc(-1 * var(--edge, 32px));
    padding: 0 var(--edge, 32px);
    box-sizing: border-box;
    border-top: 1px solid var(--border-muted);
    background: var(--bg-base);
  }
  .bar p {
    margin: 0;
    min-width: 0;
    overflow: hidden;
    font: 400 12px/16px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .status {
    color: var(--text-muted);
  }
  .refusal {
    color: var(--state-fg-danger);
  }
  .grow {
    flex: 1;
  }
</style>
