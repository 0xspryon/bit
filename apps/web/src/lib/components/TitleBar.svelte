<script lang="ts">
  /**
   * The crumb bar: identity, switching and the way back out, in one row.
   *
   * It replaced three things — a tab row of open targets, the rail's target header, and
   * the page header's target name — that each said which target you were in. Now the
   * first crumb says it once, and opens the list of every target to move sideways to.
   *
   * Which crumbs there are follows one rule each:
   *
   * - **Above target scope** (All targets) there is one chip, and it does not switch:
   *   there is nothing beside it to switch to.
   * - **The section crumb appears while the rail is hidden, and on any page below a
   *   section's own.** There it is split: its name goes back to the section, its arrow
   *   opens the list of sections. On a section's own page the rail is what moves
   *   you between Goals, Findings and Observations; with it put away nothing else can, so
   *   the crumb bar takes on exactly that job and gives it back when the rail returns. On a
   *   list page with the rail showing, a `Goals ▾` crumb would be the third statement of
   *   one word.
   * - **The goal crumb appears inside a goal** (A9 H1d): the goal's title cut short, and a
   *   switcher of at most five goals, most recently active first, with a search and "All
   *   goals" at its foot. Then the tab's crumb.
   * - **An intent's own page, and an attempt's under it,** read `… › goal › Intents › intent`
   *   and `… › Intents › intent › Attempt N` (A12, A20): Intents is the tab as it was left,
   *   and the crumbs are those pages' way back.
   * - **Target settings** reads `target › Settings › Goal defaults` (A10 T1).
   */
  import { goalIsOpen } from "@bit/contracts";

  import Badge from "./Badge.svelte";
  import CrumbContextMeter from "./CrumbContextMeter.svelte";
  import CrumbPicker from "./CrumbPicker.svelte";
  import GoalStatusChip from "./GoalStatusChip.svelte";
  import TitleBarChipSlot from "./TitleBarChipSlot.svelte";
  import WaitingCount from "./WaitingCount.svelte";
  import {
    IconAngleRight,
    IconCheck,
    IconGrid,
    IconPanel,
    IconPause,
    IconPlus,
    IconSignOut,
    IconTheme,
    IconWarning,
  } from "../icons";
  import {
    goalStatusLabel,
    goalTitle,
    needsYouLine,
    needsYouParts,
  } from "../goalFormat";
  import { navGlyphs } from "../navGlyphs";
  import { crumbMeter } from "../crumbMeter";
  import { modelNameIn, modelWithOptions } from "../modelNames";
  import { sessionHover, sessionLabel, sessionWhen } from "../conversationChat";
  import { tallyLine } from "../importerChat";
  import { parkedMark, parkedStart } from "../conversationParked";
  import { navItems } from "../mock";
  import {
    intentListPlace,
    observationListPlace,
    pathOf,
    type Place,
  } from "../place";
  import type { App } from "../app.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import YoloMark from "./YoloMark.svelte";

  let { app }: { app: App } = $props();

  let targetOpen = $state(false);
  let targetQuery = $state("");
  let sectionOpen = $state(false);
  let sectionQuery = $state("");
  let goalQuery = $state("");
  let sessionQuery = $state("");

  /**
   * The importer's session crumb (A6 D5), on the bar's right because the design puts it
   * there: it belongs to the target, not to the message being typed.
   */
  let importer = $derived(app.importer);
  let importerShown = $derived(
    app.screen === "target" && app.importerOpen && app.navItem === "assets",
  );
  let sessionName = $derived(
    importer.current === undefined ? "" : sessionLabel(importer.current),
  );
  /**
   * The session's context meter (A6 U9, D3), beside its crumb: the server's reading for its
   * import, and the live feed's newest call frame for it where that is newer. The empty
   * session before its first message has neither, and reads "0" as D3's first screen does.
   */
  // V2(chat): only the importer's crumb bar has this meter. The goal conversation keeps
  // `ContextMeter` in its own pane, fed by live frames alone, so it shows nothing after a
  // reload and no categories. V2 should give the goal conversation the same reading
  // (`ConversationContext`, a goal route) and one meter component for both.
  let contextImport = $derived(importer.current?.conversationId);
  let meter = $derived(
    crumbMeter(
      contextImport === undefined
        ? undefined
        : importer.contexts[contextImport],
      contextImport === undefined
        ? undefined
        : app.liveUsage[importer.binding.connectionKey(contextImport)],
    ),
  );
  /** A listed session's model as the list says it: its label, and what was chosen of it. */
  const sessionModel = (session: (typeof importer.listed)[number]): string =>
    modelWithOptions(
      app.harnesses,
      { instanceId: session.harnessInstanceId, harness: session.harness },
      session.model,
      session.modelOptions,
    );
  let sessionRows = $derived(
    importer.listed.filter((session) =>
      matches(
        `${sessionLabel(session, importer.parked[session.id])} ${sessionWhen(session.startedAt, Date.now())} ${session.model} ${sessionModel(session)} ${importer.parked[session.id]?.text ?? ""}`,
        sessionQuery,
      ),
    ),
  );

  const matches = (text: string, query: string) =>
    text.toLowerCase().includes(query.trim().toLowerCase());

  let targetRows = $derived(
    app.targets.filter((target) => matches(target.name, targetQuery)),
  );
  let sectionRows = $derived(
    navItems.filter((item) => matches(item.label, sectionQuery)),
  );
  /** Only this target's goals, as the Goals page reads them. */
  let goals = $derived(app.goalsTargetId === app.viewTargetId ? app.goals : []);
  /**
   * The switcher's rows (H1d): at most five goals, most recently active first — pinning is
   * ignored here — and typing filters across every goal on the target, still capped at five.
   */
  let goalRows = $derived.by(() => {
    const matching = goals
      .filter((goal) => matches(goalTitle(goal), goalQuery))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const top = matching.slice(0, 5);
    // The current goal is always listed, checked, even when five others moved since it did:
    // it leads, and the cap of five holds.
    const current = matching.find((goal) => goal.goalId === app.openGoalId);
    return current === undefined || top.includes(current)
      ? top
      : [current, ...top.slice(0, 4)];
  });
  /**
   * A goal's page: the Goals crumb shows whatever the rail is doing (A9 H1: target › Goals ›
   * …), as it does for the Auto-load page.
   */
  let goalPageShown = $derived(
    app.screen === "target" && app.navItem === "goals" && app.openGoalId !== "",
  );
  /** Whether this target's live feed broke and is being retried (bug-forge C1 fix 1, M1). */
  let feedBroken = $derived(
    app.screen === "target" &&
      app.liveTargetId === app.viewTargetId &&
      app.liveReconnecting,
  );
  /**
   * An attempt's worker transcript (bug-forge C3, A12 W1): under its goal, so the crumbs run
   * `target › Goals › goal › Intents › intent › Attempt N · Worker N`.
   */
  let attemptShown = $derived(app.screen === "target" && app.attemptPageOpen);
  /** An intent's own page is open (A20): its question is the last crumb. */
  let intentShown = $derived(app.screen === "target" && app.intentPageOpen);
  /** The intent the page is about: the page's own, or the one its attempt ran under. */
  let crumbIntent = $derived.by(() => {
    if (!attemptShown && !intentShown) return undefined;
    const id = attemptShown ? app.transcriptIntentId : app.intentPageId;
    return app.intents.find((each) => each.intentId === id);
  });
  const intentPage = (intentId: string): Place => ({
    kind: "intent",
    targetId: app.viewTargetId,
    goalId: app.openGoalId,
    intentId,
  });
  let attemptLabel = $derived.by(() => {
    const id = app.transcriptAttemptId;
    for (const intent of app.intents) {
      const found = intent.attemptList.find((each) => each.attemptId === id);
      if (found !== undefined)
        return `Attempt ${String(found.number)}${found.chainIndex === null ? "" : ` · Worker ${String(found.chainIndex + 1)}`}`;
    }
    return "Attempt";
  });
  /** Target settings: `target › Settings › Goal defaults` (A10 T1). */
  let settingsShown = $derived(
    app.screen === "target" && app.navItem === "settings",
  );
  const SETTINGS_PAGE_LABELS: Record<string, string> = {
    "goal-defaults": "Goal defaults",
    agents: "Agents",
    briefs: "Briefs",
  };
  const TAB_LABELS: Record<string, string> = {
    overview: "Overview",
    chat: "Chat",
    planner: "Planner",
    intents: "Intents",
    briefing: "Briefing",
    settings: "Settings",
  };
  let section = $derived(navItems.find((item) => item.id === app.navItem));
  /** What waits on the operator, for the hidden rail's dot (round needsyou). */
  let railWaiting = $derived(app.navCount("needs-you") ?? 0);
  let SectionGlyph = $derived(navGlyphs[section?.icon ?? ""]);
  let goal = $derived(app.navItem === "goals" ? app.openGoalView : undefined);
  let goalName = $derived(goal === undefined ? "" : goalTitle(goal));

  /** The second line of a target row: what needs attention, or when it last moved. */
  const targetFact = (lastActivity: string) =>
    lastActivity === "now" ? "active now" : `active ${lastActivity} ago`;

  function pickTarget(id: string) {
    targetOpen = false;
    if (id === app.selectedId && app.viewTargetId === id) return;
    app.openTarget(id);
  }
  function pickSection(id: string) {
    sectionOpen = false;
    app.toSection(id);
  }
  /** Switches goal and lands on the same tab of the one picked (H1d). */
  function pickGoal(goalId: string) {
    app.goalPickerOpen = false;
    if (attemptShown || intentShown) {
      // From an attempt's page or an intent's, to the goal's intents: the tab it is listed on.
      if (goalId === app.openGoalId) app.showAllIntents();
      else app.openGoal(goalId, "intents");
      return;
    }
    if (goalId !== app.openGoalId) app.openGoal(goalId, app.openGoalTab);
  }

  /** A finding's page is open (A14): its id is the last crumb, Findings the way back. */
  let findingShown = $derived(
    app.screen === "target" &&
      app.navItem === "findings" &&
      app.findings.openId !== "",
  );
  /** An observation's own page is open (A19): its number is the last crumb. */
  let observationShown = $derived(
    app.screen === "target" &&
      app.navItem === "observations" &&
      app.observations.ownPage,
  );
  /** The record open on a page of its own, as the last crumb names it; "" for none. */
  let recordLeaf = $derived.by(() => {
    if (findingShown) return app.findings.openId;
    if (!observationShown) return "";
    const row = app.observations.record?.row;
    // Its number is known once it is read; its id is too long for a crumb.
    return row === undefined ? "Observation" : `#${String(row.sequence)}`;
  });
  /**
   * The way back to the section's own page, while a page below it is open: a goal's or an
   * attempt's, a finding's (A14), an observation's (A19), Auto-load, a settings page.
   * `undefined` on the section's own page, which has nothing to go back to.
   */
  let sectionWay = $derived.by(
    (): { name: string; href: string; go: () => void } | undefined => {
      const targetId = app.viewTargetId;
      if (findingShown)
        return {
          name: "Findings",
          href: pathOf({ kind: "section", targetId, section: "findings" }),
          go: () => app.closeFinding(),
        };
      if (observationShown)
        return {
          name: "Observations",
          // The list with its filters and page.
          href: pathOf(observationListPlace(app)),
          go: () => app.observations.closePage(),
        };
      if (goalPageShown || attemptShown)
        return {
          name: "Goals",
          href: pathOf({ kind: "target", targetId }),
          go: () => app.toSection("goals"),
        };
      if (importerShown)
        return {
          name: section?.label ?? "Scope",
          href: pathOf({ kind: "scope", targetId }),
          go: () => app.toSection("assets"),
        };
      // Goal defaults is the page Settings itself opens on.
      if (settingsShown && app.targetSettingsPage !== "goal-defaults")
        return {
          name: "Settings",
          href: pathOf({
            kind: "targetSettings",
            targetId,
            page: "goal-defaults",
          }),
          go: () => app.toSettings(),
        };
      return undefined;
    },
  );

  /**
   * Whether the section crumb shows: on every page below a section's own, and wherever the
   * rail is hidden and cannot switch.
   */
  let sectionShown = $derived(
    sectionWay !== undefined || app.drawerHidden || settingsShown,
  );

  /** One crumb of the row, as the tablet's "…" menu lists it. */
  type Crumb = {
    readonly key: string;
    /** What it is, under its name in the menu. */
    readonly kind: string;
    readonly name: string;
    /** Where its menu entry goes: where the crumb itself would take you. */
    readonly go: () => void;
  };
  const stay = (): void => {};

  /**
   * Every crumb the row draws, in order, as the markup below draws them (er, D0): the
   * tablet's "…" lists all but the last two of these. A crumb that is a switcher (target,
   * section, goal) is listed as the way to its own page, where it is one of the last two
   * crumbs again and its switcher is whole: the menu does not nest a second list.
   */
  let trail = $derived.by((): readonly Crumb[] => {
    if (app.screen !== "target") return [];
    const out: Crumb[] = [
      {
        key: "target",
        kind: "Target",
        name: app.selected?.name ?? "",
        go: () => app.openTarget(app.selectedId),
      },
    ];
    if (sectionShown) {
      const at = section;
      out.push({
        key: "section",
        kind: "Section",
        name: sectionWay?.name ?? at?.label ?? "Settings",
        go:
          sectionWay?.go ??
          (() => (at === undefined ? app.toSettings() : app.toSection(at.id))),
      });
    }
    if (recordLeaf !== "") {
      out.push({
        key: "leaf",
        kind: "",
        name: recordLeaf,
        go: stay,
      });
    }
    if (goal !== undefined) {
      out.push({
        key: "goal",
        kind: "Goal",
        name: goalName,
        go: () => app.showGoalTab("overview"),
      });
      if (attemptShown || intentShown) {
        out.push({
          key: "intents",
          kind: "Goal tab",
          name: "Intents",
          go: () => app.backToIntents(),
        });
        const back = crumbIntent;
        if (attemptShown && back !== undefined) {
          out.push({
            key: "intent",
            kind: "Intent",
            name: back.question,
            go: () =>
              app.openIntentPage(back.intentId, app.transcriptAttemptId),
          });
        }
        out.push({
          key: "leaf",
          kind: "",
          name: attemptShown ? attemptLabel : (back?.question ?? "Intent"),
          go: stay,
        });
      } else {
        out.push({
          key: "leaf",
          kind: "",
          name: TAB_LABELS[app.openGoalTab] ?? "Overview",
          go: stay,
        });
      }
    }
    if (settingsShown) {
      if (app.targetSettingsPage === "agents" && app.openAgentName !== "") {
        out.push({
          key: "agents",
          kind: "Settings page",
          name: "Agents",
          go: () => app.openAgent(""),
        });
        out.push({ key: "leaf", kind: "", name: app.openAgentName, go: stay });
      } else if (
        app.targetSettingsPage === "briefs" &&
        app.openBriefMoment !== ""
      ) {
        out.push({
          key: "briefs",
          kind: "Settings page",
          name: "Briefs",
          go: () => app.openBrief(""),
        });
        out.push({
          key: "leaf",
          kind: "",
          name: app.openBriefMoment,
          go: stay,
        });
      } else {
        out.push({
          key: "leaf",
          kind: "",
          name: SETTINGS_PAGE_LABELS[app.targetSettingsPage] ?? "Goal defaults",
          go: stay,
        });
      }
    }
    if (importerShown) {
      out.push({ key: "leaf", kind: "", name: "Auto-load", go: stay });
    }
    return out;
  });
  /** The crumbs a tablet folds into its one "…": all but the last two. */
  let collapsed = $derived(trail.slice(0, -2));

  let moreOpen = $state(false);
  let moreQuery = $state("");
  let moreRoot = $state<HTMLDivElement | undefined>(undefined);
  /**
   * The menu has no filter field, so focus goes to its first entry when it opens — from a
   * key as from a tap — and the arrow keys walk on from there.
   */
  $effect(() => {
    if (!moreOpen || moreRoot === undefined) return;
    const root = moreRoot;
    queueMicrotask(() =>
      root.querySelector<HTMLButtonElement>(".options button.option")?.focus(),
    );
  });
  function pickCollapsed(crumb: Crumb) {
    moreOpen = false;
    crumb.go();
  }
</script>

<header class="titlebar">
  {#if app.screen === "target"}
    <!-- With the rail hidden, what waits on the operator still shows (round needsyou): a
         warning dot at the toggle's corner, and the count in its accessible name. -->
    <button
      class="drawer"
      aria-label={app.drawerHidden
        ? railWaiting > 0
          ? `Show panel — ${String(railWaiting)} ${railWaiting === 1 ? "thing needs" : "things need"} you`
          : "Show panel"
        : "Hide panel"}
      aria-pressed={!app.drawerHidden}
      title={app.drawerHidden ? "Show panel" : "Hide panel"}
      onclick={() => (app.drawerHidden = !app.drawerHidden)}
    >
      <IconPanel width="15" height="15" />
      {#if app.drawerHidden && railWaiting > 0}
        <span class="waiting-dot" aria-hidden="true"></span>
      {/if}
    </button>
  {/if}

  <!--
    The crumbs, each a direct child with the separators between them, so the tablet rule
    below can count from the end (er, D0): under 1280 px the row is one "…" and the last two
    crumbs, and the "…" opens a menu of every crumb it stands for.
  -->
  <nav class="crumbs" aria-label="Breadcrumb">
    {#if app.screen === "target"}
      {#if collapsed.length > 0}
        <div class="crumb-more" bind:this={moreRoot}>
          <CrumbPicker
            label="Earlier crumbs"
            placeholder="Earlier crumbs"
            title={collapsed.map((each) => each.name).join(" › ")}
            width={360}
            searchable={false}
            bind:open={moreOpen}
            bind:query={moreQuery}
          >
            {#snippet trigger()}
              <span class="more-dots" aria-hidden="true">…</span>
              <span class="visually-hidden">Earlier crumbs</span>
            {/snippet}
            {#snippet rows()}
              {#each collapsed as crumb (crumb.key)}
                <button
                  class="option more-option"
                  data-crumb={crumb.key}
                  onclick={() => pickCollapsed(crumb)}
                >
                  <span class="option-main">
                    <span class="option-name" title={crumb.name}
                      >{crumb.name}</span
                    >
                    <span class="option-sub">{crumb.kind}</span>
                  </span>
                </button>
              {/each}
            {/snippet}
          </CrumbPicker>
        </div>
      {/if}
      <CrumbPicker
        label="Switch target"
        placeholder="Find target…"
        title={app.selected?.name ?? ""}
        bind:open={
          () => targetOpen,
          (open) => {
            // The numbers beside the other targets are read as the list opens.
            if (open && !targetOpen) void app.needsYou.loadCounts();
            targetOpen = open;
          }
        }
        bind:query={targetQuery}
        onenter={() => {
          const first = targetRows[0];
          if (first !== undefined) pickTarget(first.id);
        }}
      >
        {#snippet trigger()}
          <Badge name={app.selected?.name ?? "?"} size={16} tone="current" />
          <span class="crumb-text" title={app.selected?.name ?? ""}
            >{app.selected?.name ?? ""}</span
          >
        {/snippet}
        {#snippet rows()}
          {#each targetRows as target (target.id)}
            {@const current = target.id === app.selectedId}
            {@const missing = target.status === "missing"}
            {@const waiting = app.needsYou.waitingOn(target.id) ?? 0}
            <button
              class="option"
              aria-current={current}
              onclick={() => pickTarget(target.id)}
            >
              <Badge
                name={target.name}
                size={28}
                letters={2}
                tone={current ? "current" : missing ? "quiet" : "plain"}
              />
              <span class="option-main">
                <span class={["option-name", missing && "dim"]}>
                  {target.name}
                </span>
                {#if missing}
                  <span class="option-sub warn" title={target.detail}>
                    cannot be opened
                  </span>
                {:else}
                  <span class="option-sub"
                    >{targetFact(target.lastActivity)}</span
                  >
                {/if}
              </span>
              {#if waiting > 0}<WaitingCount {waiting} />{/if}
              {#if current}
                <IconCheck class="option-end" width="14" height="14" />
              {:else if missing}
                <IconWarning class="option-end warn" width="14" height="14" />
              {/if}
            </button>
          {:else}
            <p class="none">No target matches.</p>
          {/each}
        {/snippet}
        {#snippet footer()}
          <button
            class="foot-item"
            onclick={() => {
              targetOpen = false;
              app.openNewTarget();
            }}
          >
            <IconPlus width="14" height="14" />
            New target
          </button>
          <button
            class="foot-item"
            onclick={() => {
              targetOpen = false;
              app.toAllTargets();
            }}
          >
            All targets
            <IconAngleRight width="13" height="13" />
          </button>
        {/snippet}
      </CrumbPicker>

      <!--
      The section crumb. Below a section's own page it is the way back, whatever the rail
      is doing (no page there has a back button of its own), with the list of sections on
      its arrow; on a section's own page, with the rail hidden, the whole crumb opens the
      list.
    -->
      {#if sectionShown}
        <IconAngleRight class="sep" width="12" height="12" />
        <CrumbPicker
          label="Switch section"
          placeholder="Find section…"
          title={section?.label ?? "Settings"}
          width={260}
          way={sectionWay}
          bind:open={sectionOpen}
          bind:query={sectionQuery}
          onenter={() => {
            const first = sectionRows[0];
            if (first !== undefined) pickSection(first.id);
          }}
        >
          {#snippet trigger()}
            {#if SectionGlyph}<SectionGlyph
                class="crumb-icon"
                width="13"
                height="13"
              />{/if}
            <span class="crumb-text">{section?.label ?? "Settings"}</span>
          {/snippet}
          {#snippet rows()}
            {#each sectionRows as item (item.id)}
              {@const Glyph = navGlyphs[item.icon]}
              {@const count = app.navCount(item.id)}
              <button
                class="option"
                aria-current={item.id === app.navItem}
                onclick={() => pickSection(item.id)}
              >
                {#if Glyph}<Glyph width="15" height="15" />{/if}
                <span class="option-main">
                  <span class="option-name">{item.label}</span>
                </span>
                {#if count !== undefined}
                  <span class={["section-count", item.attention && "waiting"]}>
                    {count}
                  </span>
                {/if}
              </button>
            {:else}
              <p class="none">No section matches.</p>
            {/each}
          {/snippet}
        </CrumbPicker>
      {/if}

      {#if recordLeaf !== ""}
        <IconAngleRight class="sep" width="12" height="12" />
        <span class="crumb-leaf" aria-current="page">{recordLeaf}</span>
      {/if}

      {#if goal !== undefined}
        <IconAngleRight class="sep" width="12" height="12" />
        <CrumbPicker
          label="Switch goal"
          long
          placeholder="Find goal…"
          title={goalName}
          width={560}
          bind:open={
            () => app.goalPickerOpen, (open) => app.setGoalPicker(open)
          }
          bind:query={goalQuery}
          onenter={() => {
            const first = goalRows[0];
            if (first !== undefined) pickGoal(first.goalId);
          }}
        >
          {#snippet trigger()}
            <span class="crumb-text" title={goalName}>{goalName}</span>
          {/snippet}
          {#snippet rows()}
            {#each goalRows as row (row.goalId)}
              {@const current = row.goalId === app.openGoalId}
              {@const ended = !goalIsOpen(row.status)}
              <button
                class="option goal-option"
                aria-current={current}
                onclick={() => pickGoal(row.goalId)}
              >
                <span class="option-mark" aria-hidden="true">
                  {#if current}<IconCheck width="12" height="12" />{/if}
                </span>
                <span
                  class={["option-name", "goal-name", ended && "dim"]}
                  title={goalTitle(row)}
                >
                  {goalTitle(row)}
                </span>
                {#if row.attention.needed}
                  <span class="goal-state attention" title={needsYouParts(row)}>
                    <IconWarning width="10" height="10" />
                    {needsYouLine(row)}
                  </span>
                {:else}
                  <span
                    class={[
                      "goal-state",
                      ended && "dim",
                      row.status === "running" && "running",
                    ]}
                  >
                    {#if row.status === "running"}
                      <span class="state-dot" aria-hidden="true"></span>
                    {:else if row.status === "paused"}
                      <IconPause width="9" height="9" />
                    {:else if row.status === "completed_met"}
                      <IconCheck width="10" height="10" />
                    {/if}
                    {goalStatusLabel(row)}
                  </span>
                {/if}
              </button>
            {:else}
              <p class="none">No goal matches.</p>
            {/each}
          {/snippet}
          {#snippet footer()}
            <button
              class="foot-item all-goals"
              onclick={() => {
                app.goalPickerOpen = false;
                app.toSection("goals");
              }}
            >
              All goals
              <span class="all-count">{goals.length}</span>
            </button>
          {/snippet}
        </CrumbPicker>
        <IconAngleRight class="sep" width="12" height="12" />
        {#if attemptShown || intentShown}
          <!-- A12 W1, A20: Intents, then the intent, lead back; the page's own is the leaf. -->
          <PlaceLink
            {app}
            cls="crumb-plain"
            title="Intents"
            place={intentListPlace(app)}
            onfollow={() => app.backToIntents()}>Intents</PlaceLink
          >
          {#if attemptShown && crumbIntent !== undefined}
            {@const back = crumbIntent}
            <IconAngleRight class="sep" width="12" height="12" />
            <PlaceLink
              {app}
              cls="crumb-plain crumb-intent mono"
              title={back.question}
              place={intentPage(back.intentId)}
              onfollow={() =>
                app.openIntentPage(back.intentId, app.transcriptAttemptId)}
              >{back.question}</PlaceLink
            >
          {/if}
          <IconAngleRight class="sep" width="12" height="12" />
          {#if attemptShown}
            <span class="crumb-leaf" aria-current="page">{attemptLabel}</span>
          {:else}
            <span
              class="crumb-leaf crumb-intent"
              aria-current="page"
              title={crumbIntent?.question}
              >{crumbIntent?.question ?? "Intent"}</span
            >
          {/if}
        {:else}
          <span class="crumb-leaf" aria-current="page"
            >{TAB_LABELS[app.openGoalTab] ?? "Overview"}</span
          >
        {/if}
      {/if}

      {#if settingsShown}
        <IconAngleRight class="sep" width="12" height="12" />
        {#if app.targetSettingsPage === "agents" && app.openAgentName !== ""}
          <!-- A definition read-only (A10 T5): Agents is the way back, the name the leaf. -->
          <button
            type="button"
            class="crumb-plain"
            title="Agents"
            onclick={() => app.openAgent("")}>Agents</button
          >
          <IconAngleRight class="sep" width="12" height="12" />
          <span class="crumb-leaf mono-leaf">{app.openAgentName}</span>
        {:else if app.targetSettingsPage === "briefs" && app.openBriefMoment !== ""}
          <!-- A brief read-only (A10 B4): Briefs is the way back, the moment the leaf. -->
          <button
            type="button"
            class="crumb-plain"
            title="Briefs"
            onclick={() => app.openBrief("")}>Briefs</button
          >
          <IconAngleRight class="sep" width="12" height="12" />
          <span class="crumb-leaf mono-leaf">{app.openBriefMoment}</span>
        {:else}
          <span class="crumb-leaf"
            >{SETTINGS_PAGE_LABELS[app.targetSettingsPage] ??
              "Goal defaults"}</span
          >
        {/if}
      {/if}

      <!-- The Auto-load page is a sub-page of Scope, the way an open goal is of Goals, so
         it is one more crumb: where you are, with the target still the first. -->
      {#if importerShown}
        <IconAngleRight class="sep" width="12" height="12" />
        <span class="crumb-leaf">Auto-load</span>
      {/if}
    {:else if app.screen === "new-target"}
      <!--
      Above target scope, and two crumbs rather than one — the only place that happens up
      here. The first is a way back out, which matters on this screen because it is the one
      page above target scope that the operator can be *in* rather than at: A3 shows
      exactly this, and without the first crumb Cancel is the only exit.
    -->
      <button class="chip-back" onclick={() => app.cancelNewTarget()}>
        <IconGrid width="13" height="13" />
        All targets
      </button>
      <IconAngleRight class="sep" width="12" height="12" />
      <span class="crumb-leaf">New target</span>
    {:else}
      <!-- Above target scope: one chip, and nothing to switch it to. -->
      <span class="chip-all">
        <IconGrid width="13" height="13" />
        All targets
      </span>
    {/if}
  </nav>

  <div class="right">
    {#if goal !== undefined && (goal.status !== "running" || goal.windDown != null)}
      <!--
        The goal's status, but not while it runs (A9 H1: "No chips while the goal is
        running — the tabs say it"; bug-forge C1 fix 1). Paused, winding down and ended keep
        theirs.
      -->
      <GoalStatusChip
        status={goal.status}
        label={goalStatusLabel(goal)}
        windingDown={goal.windDown != null}
      />
    {/if}
    <!-- YOLO mode's mark, while the goal runs too (round yolo1): its tabs do not say it. -->
    {#if goal?.yolo !== undefined}<YoloMark yolo={goal.yolo} />{/if}
    {#if importerShown}
      <CrumbContextMeter
        {meter}
        harness={importer.current?.harness ?? "This harness"}
        modelName={(model) =>
          modelNameIn(
            app.harnesses,
            {
              instanceId: importer.current?.harnessInstanceId,
              harness: importer.current?.harness,
            },
            model,
          )}
        counting={contextImport !== undefined &&
          importer.countingBreakdown.has(contextImport)}
        onopen={() => {
          if (contextImport !== undefined) {
            void importer.readContext(contextImport, true);
          }
        }}
        onclose={() => {
          importer.leaveBreakdown(contextImport);
        }}
      />
    {/if}
    <!--
      What a chat on screen placed here (`titleBarChips.svelte.ts`): A7-S's sub-agents chip,
      which E8 draws after the meter and before the session chip. Nothing today.
    -->
    <TitleBarChipSlot />
    {#if importerShown && importer.current !== undefined}
      <!--
        The session chip is what gives way on a narrow window (A7-S review 3): its name
        ellipses rather than push the right group past the window's edge.
      -->
      <div class="session-slot">
        <CrumbPicker
          label="Importer sessions"
          placeholder="Find a session…"
          width={410}
          align="end"
          chip
          searchable={false}
          bind:open={importer.pickerOpen}
          bind:query={sessionQuery}
          onenter={() => {
            const first = sessionRows[0];
            if (first !== undefined) importer.open(first.id);
          }}
        >
          {#snippet trigger()}
            {#if importer.question !== undefined}
              <!--
              E6's local signal (A6 D9): the session on screen waits on the operator's answer.
              In the warning colour, and said in words to a reader that cannot see it.
            -->
              <span class="question-dot" aria-hidden="true"></span>
              <span class="visually-hidden">Waiting on you:</span>
            {:else if importer.current?.working}
              <span class="working-dot" aria-hidden="true"></span>
            {:else if importer.current?.tally.messages === 0}
              <IconPlus width="11" height="11" />
            {/if}
            <span
              class="crumb-text crumb-session"
              title={importer.current === undefined
                ? undefined
                : sessionHover(importer.current, Date.now())}
              >{sessionName}</span
            >
          {/snippet}
          {#snippet rows()}
            <p class="group-label">Importer sessions · {app.selected?.name}</p>
            {#each sessionRows as session (session.id)}
              {@const current = session.id === importer.currentId}
              {@const parked = importer.parked[session.id]}
              <!--
              D5's row: the name and the model it ended on, then what it wrote and when. The
              name is the harness's title (S9) — agent-authored, so a plain label, isolated
              so a bidi control in it cannot reorder the row — or the time where it has none.
              The date stays on the row either way: it is bit's own, and outlives the title.
            -->
              <button
                class="option session-row"
                aria-current={current}
                title={sessionHover(session, Date.now(), parked)}
                onclick={() => importer.open(session.id)}
              >
                <span class="check" aria-hidden="true">
                  {#if current}<IconCheck width="13" height="13" />{/if}
                </span>
                <span class="option-main">
                  <span class="session-line session-head">
                    <span class="session-name"
                      >{sessionLabel(session, parked)}</span
                    >
                    <!--
                    A "Not sent" row (nothing said, listed only for the parked words it
                    holds) opened nothing on any model, and its `model` is the empty page's
                    placeholder rather than the chip's pick: no model is shown.
                  -->
                    {#if session.tally.messages !== 0}
                      <span class="session-model" title={session.model}
                        >{sessionModel(session)}</span
                      >
                    {/if}
                  </span>
                  <span class="session-line">
                    <span class="session-tally">{tallyLine(session.tally)}</span
                    >
                    <span class="session-when"
                      >{sessionWhen(session.startedAt, Date.now())}</span
                    >
                  </span>
                  <!--
                  Parked words (U8 review 4): marked on a session with a name of its own,
                  whose label does not say so, and quoted on every such row, so two rows
                  holding some are told apart. The operator's words, isolated as a title is.
                -->
                  {#if parked !== undefined}
                    <span class="session-line session-parked">
                      {#if session.tally.messages !== 0}
                        <span class="parked-mark">{parkedMark(parked)}</span>
                      {/if}
                      <span class="parked-words"
                        >“<span class="parked-text"
                          >{parkedStart(parked.text)}</span
                        >”</span
                      >
                    </span>
                  {/if}
                </span>
              </button>
            {:else}
              <p class="none">No session matches.</p>
            {/each}
          {/snippet}
          {#snippet footer()}
            <button
              class="foot-item new-session"
              onclick={() => importer.start()}
            >
              <IconPlus width="14" height="14" />
              <span class="new-session-text">
                <span>Start a new session</span>
                <span class="new-session-sub">
                  Empty thread, same target. What it writes adds to the scope
                  that is already there.
                </span>
              </span>
            </button>
          {/snippet}
        </CrumbPicker>
      </div>
    {/if}
    {#if app.reconnecting}
      <span class="chip" role="status">Reconnecting…</span>
    {:else if feedBroken}
      <!--
        The target's live feed is down and being retried (bug-forge C1 fix 1, M1): the one
        thing the records bar said about the connection that the operator needs. Nothing
        while the feed is healthy; the full sentence on hover.
      -->
      <span class="chip feed" role="status" title={app.liveDetail}
        >Live feed reconnecting…</span
      >
    {/if}
    <button
      class="theme"
      onclick={() => app.toggleTheme()}
      aria-label="Switch to {app.theme === 'dark' ? 'light' : 'dark'} theme"
      title="Theme"
    >
      <IconTheme width="15" height="15" />
    </button>
    <!-- Round "lan": sessions are kept, so signing out is the operator's to do. -->
    <button
      class="bar-action"
      onclick={() => void app.signOutNow()}
      aria-label="Sign out"
      title="Sign out"
    >
      <IconSignOut width="15" height="15" />
    </button>
  </div>
</header>

<style>
  .titlebar {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    height: var(--titlebar-h);
    padding: 0 4px 0 0;
    background: var(--bg-deep);
    border-bottom: 1px solid var(--border-base);
  }
  .drawer,
  .theme,
  .bar-action {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    border: 0;
    background: transparent;
    cursor: pointer;
  }
  .drawer {
    position: relative;
    width: 38px;
    height: 38px;
    color: var(--icon-base);
  }
  .waiting-dot {
    position: absolute;
    top: 9px;
    right: 8px;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--state-fg-warning);
  }
  .drawer[aria-pressed="false"] {
    color: var(--icon-muted);
  }
  .drawer:hover {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  .theme,
  .bar-action {
    width: 30px;
    height: 30px;
    border-radius: 5px;
    color: var(--icon-muted);
  }
  .theme:hover,
  .bar-action:hover {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }

  /*
   * The crumbs' row. It shrinks, and never clips: a picker's list hangs below it.
   */
  .crumbs {
    display: flex;
    flex: 0 1 auto;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  /*
   * A tablet (er, D0; replaces Follow-ups T's "…" per crumb): the row is one "…" and the
   * last two crumbs. Counted from the end over the row's elements, separators included: the
   * last crumb is the last child, the one before it the third from last, and the separator
   * before that (fourth from last) stays to follow the "…". Everything earlier is not drawn;
   * the "…" (`.crumb-more`, the row's first child, there only while a crumb is folded) opens
   * a menu of every folded crumb by its full name. From 1280 px the row is as it was and
   * the "…" is not drawn.
   */
  .crumb-more {
    display: none;
  }
  @media (max-width: 1279px) {
    .titlebar .crumbs > .crumb-more {
      display: flex;
      flex: none;
    }
    .titlebar .crumbs > :global(:not(.crumb-more):nth-last-child(n + 5)) {
      display: none;
    }
  }
  /* The "…" says it opens a list by itself: no caret beside it. */
  .crumb-more :global(.crumb > .caret) {
    display: none;
  }
  .more-dots {
    font: 500 12px/16px var(--font-sans);
  }
  .crumb-more :global(.option-name) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .crumb-text {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .titlebar :global(.crumb-icon) {
    flex: none;
    color: var(--icon-muted);
  }
  .titlebar :global(.sep) {
    flex: none;
    color: var(--icon-faint);
  }

  .chip-all {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 26px;
    margin-left: 10px;
    padding: 0 8px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  /* The same chip, but it goes somewhere. */
  .chip-back {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 26px;
    margin-left: 10px;
    padding: 0 8px;
    box-sizing: border-box;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .chip-back:hover {
    background: var(--overlay-hover);
    border-color: var(--border-base);
  }
  .goal-option {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .option-mark {
    display: inline-flex;
    flex: none;
    width: 12px;
    color: var(--icon-base);
  }
  .goal-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .goal-state {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    color: var(--text-muted);
    font: 400 11px/14px var(--font-sans);
  }
  .goal-state.attention {
    color: var(--state-fg-warning);
  }
  /* Running is green, dot and word (bug-forge 6). */
  .goal-state.running {
    color: var(--running-fg);
  }
  .state-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--running-fg);
  }
  .all-goals {
    justify-content: space-between;
  }
  .all-count {
    color: var(--text-faint);
    font: 400 11px/1 var(--font-mono);
  }
  .crumbs :global(.crumb-plain) {
    display: inline-flex;
    flex: none;
    align-items: center;
    height: 26px;
    padding: 0 6px;
    border: 0;
    border-radius: 5px;
    background: none;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    text-decoration: none;
    cursor: pointer;
  }
  /* The attempt page's intent crumb (A12 W1): the question in mono, cut by CSS. */
  .crumbs :global(.crumb-plain.crumb-intent) {
    display: inline-block;
    flex: 0 10 auto;
    min-width: 0;
    max-width: 300px;
    overflow: hidden;
    font: 400 12px/26px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .crumbs :global(.crumb-plain:hover) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .crumb-leaf {
    flex: none;
    padding: 0 6px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  /* An intent page's own crumb (A20): its question, cut; whole on hover and in the page. */
  .crumb-leaf.crumb-intent {
    flex: 0 10 auto;
    min-width: 0;
    max-width: 380px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .crumb-leaf.mono-leaf {
    font-family: var(--font-mono);
  }

  .section-count {
    flex: none;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-mono);
  }
  .section-count.waiting {
    color: var(--state-fg-warning);
  }
  /* A6 D3: a dot with a ring, while the importer is working. Not a state colour. */
  .working-dot {
    flex: none;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--text-base);
    box-shadow: 0 0 0 3px var(--overlay-pressed);
  }
  /* The session waits on the operator's answer (A7-Q's E6 signal, drawn in A7-S). */
  .question-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--state-fg-warning);
  }
  .group-label {
    margin: 0;
    padding: 6px 8px 4px;
    color: var(--text-faint);
    font: 600 10px/1 var(--font-sans);
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }
  /* A title is agent-authored: isolated, so a bidi control in it stays inside it. */
  .crumb-session {
    max-width: 260px;
    unicode-bidi: isolate;
  }
  /*
   * D5: two lines. The first is the name with the model right after it; the second is what
   * the session wrote on the left and when it started on the right.
   */
  .session-row .option-main {
    gap: 3px;
  }
  .session-line {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
  }
  /*
   * The name is what the operator scans for, so it keeps most of the width: when the two do
   * not fit, both truncate, the model four times as fast for its width. A long model id
   * (`openrouter/…`, 190 px and more) would otherwise leave the name a third of the row. The model's whole id is its own tooltip.
   */
  .session-head {
    justify-content: flex-start;
    gap: 8px;
  }
  .session-name {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }
  .session-row[aria-current="true"] .session-name {
    font-weight: 500;
  }
  .session-model,
  .session-when {
    flex: none;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
  }
  /*
   * Shrinks four times as fast as the name, but never away (U8 review 3): flex shrink is
   * weighted by basis, so a name past about 450px would otherwise take the model to 0px and
   * leave only the gap. A stub and its ellipsis say a model is there; the tooltip names it.
   */
  .session-model {
    flex: 0 4 auto;
    min-width: 5ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-parked {
    justify-content: flex-start;
    gap: 8px;
  }
  .parked-mark {
    flex: none;
    color: var(--state-fg-warning);
    font: 500 11px/16px var(--font-sans);
  }
  .parked-words {
    min-width: 0;
    overflow: hidden;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .parked-text {
    unicode-bidi: isolate;
  }
  .session-tally {
    min-width: 0;
    overflow: hidden;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .check {
    display: inline-flex;
    flex: none;
    width: 14px;
    color: var(--icon-base);
  }
  .new-session {
    align-items: flex-start;
  }
  .new-session-text > span:first-child {
    color: var(--text-base);
  }
  .new-session-text {
    display: flex;
    flex-direction: column;
    gap: 1px;
    text-align: left;
  }
  .new-session-sub {
    color: var(--text-muted);
    font-size: 11px;
    line-height: 15px;
  }

  /*
    Shrinks, with the session chip the one part that does (A7-S review 3): kept whole, the
    right group pushed the page sideways on a portrait tablet once the sub-agents chip
    joined it.
  */
  .right {
    display: flex;
    flex: 0 1 auto;
    align-items: center;
    gap: 8px;
    /* The status chip and the theme toggle keep their room: the crumbs give way first
       (bug-forge C3, an attempt page at 1024). */
    min-width: fit-content;
    margin-left: auto;
  }
  .session-slot {
    display: flex;
    flex: 0 1 auto;
    min-width: 0;
  }
  .session-slot :global(.crumb-picker) {
    flex: 0 1 auto;
  }
  .session-slot :global(.crumb) {
    max-width: 100%;
  }
  /* The persistent half of the reconnecting signal: dismissing the banner
     must not hide a dead connection. */
  .chip {
    padding: 3px 9px;
    border: 1px solid var(--state-border-danger);
    border-radius: 99px;
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
    font-size: 11px;
  }
  /* Quieter than a dead server: the page still works, live activity waits. */
  .chip.feed {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    white-space: nowrap;
  }
</style>
