<script lang="ts">
  /**
   * The Surface graph page (SGP, design G0–G8): the target's surface tree as a table, with
   * the counts bit already keeps for one goal (or the whole target), a filter, and a sheet
   * that lists one node's records.
   *
   * **It shows only what bit already records and reads.** A row counts open questions,
   * positives at their main place, and unfinished intents (round graphids): an open row its
   * own, a closed one with how many more are inside it ("+N"). The whole target follows the
   * same rules over every goal, with its assets beside them. A positive that no node holds is
   * said under the rows. Refresh re-reads; the asset figures follow the record on their own
   * (below), and a merge or a split of the tree re-reads all of it.
   *
   * **Parameters are tucked away (round graphids).** A cookie or a field with nothing counted
   * on it is behind its parent's "+N more" row, which opens as a node does. A filter, a link
   * and the keyboard reach it all the same.
   *
   * **Scope is on the rows (round estate).** The Assets page's Estate tab was this tree
   * again; what only it had is here. A host's row says whether it is in scope, excluded or
   * not covered, and how many assets it holds; any other row says so when it differs from
   * its host. A row whose assets were only imported says "not yet seen". The row under the
   * pointer, the focused row and the open row carry Exclude or Include — a host's label,
   * or one asset's — and the sheet has every label's control with its reach and its reason.
   * Three scope filters sit beside the quick filters, each with the count of assets under
   * it. Those counts, each host's, and the header's follow a worker as it records: the app
   * re-reads them behind the record while this page is open (`App`'s live refresh).
   *
   * **What was reached through a host is under it (round contexts3, A24).** The services and
   * file servers a bug let an agent reach come after the host's endpoints, on a darker band
   * under a heading of their own, each with its ways in, its status and its impact
   * (`surfaceReached.ts`). They are in no count of nodes, hosts or assets, and carry no
   * Exclude. A chip leaves only them; one opens in a sheet of its own. They follow the
   * record while the page is open.
   *
   * **The rows are windowed.** A row's height follows from its kind and the table's width, so
   * the table draws only the rows in view (and a margin) between two spacers. When a live
   * re-read adds a row above the view, the scroll moves with it: what is being read stays. 80 hosts and some 5,000 nodes open and
   * scroll at the cost of the ~60 rows on screen. The row holding the keyboard focus is
   * always drawn, at its own place, even when it is scrolled out of the window: the focus
   * stays on it, and ↑ ↓ go on from it.
   *
   * **Keys** (G8): ↑ ↓ move between rows (and swap the sheet's node while it is open),
   * → ← open and close a node or step into and out of it, Enter opens the sheet, `/`
   * focuses the filter, Esc closes the sheet — or, with no sheet, clears the filter.
   */
  import { tick, untrack } from "svelte";

  import Button from "../components/Button.svelte";
  import ConfirmAction from "../components/ConfirmAction.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import ReachedArrow from "../components/ReachedArrow.svelte";
  import ReachedMark from "../components/ReachedMark.svelte";
  import ReachedSheet from "../components/ReachedSheet.svelte";
  import MenuButton, { type MenuItem } from "../components/MenuButton.svelte";
  import SurfaceBadge from "../components/SurfaceBadge.svelte";
  import SurfaceQuery from "../components/SurfaceQuery.svelte";
  import SurfaceSheet from "../components/SurfaceSheet.svelte";
  import {
    IconAngleDown,
    IconAngleRight,
    IconCheck,
    IconGoal,
    IconRefresh,
    IconWarning,
  } from "../icons";
  import { statusLabel } from "../goalFormat";
  import { applyPlace, pathOf, placeOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import { ASSET_LABEL_REACH, HOST_LABEL_REACH } from "@bit/contracts";
  import {
    CHIPS,
    SCOPE_CHIPS,
    SCOPE_CHIP_LABELS,
    WHOLE_TARGET,
    ancestorsOf,
    assetsText,
    columnsOf,
    constraintsOn,
    countCell,
    hasToken,
    parseQuery,
    rowAction,
    scopeToken,
    sizeText,
    toggleHas,
    toggleScope,
    type Column,
    type GraphNode,
    type MoreRow,
    type NodeRow,
    type NodeTemplate,
    type Row,
    type ScopeAction,
  } from "../surfaceGraph";
  import {
    KIND_WORDS,
    OTHER_GOAL,
    reachedOn,
    rowWaysIn,
    heldLabel,
    toggleReached,
    wayInText,
    whyHeld,
    type HeadingRow,
    type ReachedRow,
  } from "../surfaceReached";
  import type { App } from "../app.svelte";
  import type { SurfaceFailure } from "../surfaceGraph.svelte";

  let { app }: { app: App } = $props();

  const graph = $derived(app.surfaceGraph);

  /** How tall each kind of row is; the window counts on it. A node's is always this. */
  const ROW = 32;
  const TALL = { heading: 32, reached: 52, bare: 52 };
  /**
   * In a narrow table, where kind, address, impact and why an option holds leave the row for
   * the sheet.
   */
  const TALL_NARROW = { heading: 44, reached: 64, bare: 44 };
  /** The widest table that is narrow: a tablet's, or a laptop's beside the rail. */
  const NARROW = 950;
  /** Rows drawn beyond each edge of the view. */
  const OVERSCAN = 12;
  /** The view's height before it is measured (and in a DOM without layout). */
  const UNMEASURED = 960;

  const COLUMN_LABELS: Readonly<Record<Column, string>> = {
    assets: "Assets",
    q: "Q",
    pos: "Positives",
    int: "Int",
  };
  const INSIDE = "+N on a closed row: that many more inside it.";
  const COLUMN_TITLES: Readonly<Record<Column, string>> = {
    assets: `Hosts and endpoints recorded on the node. ${INSIDE}`,
    q: `Open questions about the node. ${INSIDE}`,
    pos: `Positives, each counted once, where its worker placed the claim. One still being checked counts; a dismissed one does not. ${INSIDE}`,
    int: `Unfinished intents that name the node. ${INSIDE}`,
  };

  let columns = $derived(columnsOf(graph.goal));
  let tokens = $derived(parseQuery(graph.query));
  let filtering = $derived(graph.matches !== undefined);
  /** The scope filter that is on, if one is. */
  let scopeOn = $derived(scopeToken(graph.query));
  /** A scope filter is on and the assets it reads are not known: no match is not an answer. */
  let scopeUnknown = $derived(
    scopeOn !== undefined && graph.assets === undefined,
  );

  /** What a row's Exclude or Include reaches, for its title: the contract's own clause. */
  const reachOf = (node: GraphNode, action: ScopeAction): string =>
    action.subject === "host"
      ? `${action.label} ${node.name}: ${HOST_LABEL_REACH}`
      : `${action.label} ${node.badge} ${node.name}: ${ASSET_LABEL_REACH}`.replace(
          /\s+/gu,
          " ",
        );

  let scroller = $state<HTMLElement | undefined>(undefined);
  let queryInput = $state<HTMLInputElement | undefined>(undefined);
  let pickerHost = $state<HTMLElement | undefined>(undefined);
  let clearFilters = $state<HTMLButtonElement | undefined>(undefined);
  let scrollTop = $state(0);
  let viewport = $state(0);
  /** The row that holds the keyboard focus (its id); "" for the first row. */
  let cursor = $state("");

  let tableWidth = $state(0);
  let narrow = $derived(tableWidth > 0 && tableWidth <= NARROW);

  let rows = $derived(graph.rows);
  const heightOf = (row: Row): number => {
    if (row.kind !== "heading" && row.kind !== "reached") return ROW;
    // Behind a service there is no way in to name: that row is one line.
    const kind =
      row.kind === "reached" && rowWaysIn(row.thing).named.length === 0
        ? "bare"
        : row.kind;
    return (narrow ? TALL_NARROW : TALL)[kind];
  };
  /** Where each row starts, and after the last one the end of them all. */
  let tops = $derived.by(() => {
    const starts = [0];
    for (const row of rows) starts.push((starts.at(-1) ?? 0) + heightOf(row));
    return starts;
  });
  const topOf = (index: number): number =>
    tops[Math.max(0, Math.min(rows.length, index))] ?? 0;
  /** The row at a height: the last one that starts at or above it. */
  const rowAt = (starts: readonly number[], at: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((starts[middle] ?? 0) <= at) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  let first = $derived(
    Math.max(0, Math.min(rows.length, rowAt(tops, scrollTop) - OVERSCAN)),
  );
  let last = $derived(
    Math.min(
      rows.length,
      rowAt(tops, scrollTop + (viewport > 0 ? viewport : UNMEASURED)) +
        1 +
        OVERSCAN,
    ),
  );
  let focusId = $derived(
    cursor !== "" && rows.some((row) => row.id === cursor)
      ? cursor
      : (rows[0]?.id ?? ""),
  );
  let focusIndex = $derived(rows.findIndex((row) => row.id === focusId));
  /**
   * The rows drawn: the window, plus the focused row when it is outside it, in tree order.
   * Each carries its index in {@link rows}; one outside the window is laid at its own place.
   */
  let shown = $derived.by((): { row: Row; index: number; out: boolean }[] => {
    const window = rows
      .slice(first, last)
      .map((row, offset) => ({ row, index: first + offset, out: false }));
    const focused = rows[focusIndex];
    if (focused === undefined || (focusIndex >= first && focusIndex < last))
      return window;
    const extra = { row: focused, index: focusIndex, out: true };
    return focusIndex < first ? [extra, ...window] : [...window, extra];
  });
  /**
   * Each drawn row's place among its drawn siblings (`aria-posinset`, `aria-setsize`), so a
   * screen reader need not count them from the few rows in the DOM.
   */
  let siblings = $derived.by(() => {
    const sizes = new Map<string | null, number>();
    const places = new Map<string, number>();
    for (const row of rows) {
      const size = (sizes.get(row.parentId) ?? 0) + 1;
      sizes.set(row.parentId, size);
      places.set(row.id, size);
    }
    return { sizes, places };
  });

  /** The goal's name in the table's header and the picker's trigger. */
  let goalName = $derived(
    graph.wholeTarget ? "Whole target" : (graph.goalView?.title ?? ""),
  );

  let pickerItems = $derived.by((): MenuItem[] => {
    const goals = [...graph.goals].sort((a, b) => b.createdAt - a.createdAt);
    return [
      ...goals.map((goal, index) => ({
        id: goal.goalId,
        label: goal.title,
        hint: `${statusLabel(goal.status)} · counts for this goal`,
        current: graph.goal === goal.goalId,
        separator: index === goals.length - 1,
      })),
      {
        id: WHOLE_TARGET,
        label: "Whole target",
        hint: "Every goal together, with assets",
        current: graph.wholeTarget,
      },
    ];
  });

  const origin = (): string =>
    typeof location === "undefined" ? "" : location.origin;
  let pageLink = $derived(`${origin()}${pathOf(placeOf(app))}`);
  let nodeLink = $derived(
    graph.selected === ""
      ? ""
      : `${origin()}${pathOf({
          kind: "surface",
          targetId: graph.targetId,
          goal: graph.goal === "" ? undefined : graph.goal,
          query: graph.query.trim() === "" ? undefined : graph.query,
          node: graph.selected,
        })}`,
  );
  /** A node, or one of what was reached, open on this page as it is filtered now. */
  const openedAt = (open: { node?: string; reached?: string }): string =>
    pathOf({
      kind: "surface",
      targetId: graph.targetId,
      goal: graph.goal === "" ? undefined : graph.goal,
      query: graph.query.trim() === "" ? undefined : graph.query,
      ...open,
    });
  /** A reason typed in the sheet and not sent. */
  let writing = $state(false);
  /** The address names something reached through a host that this target does not hold. */
  /** Never while the page is being read again, as on every arrival: it may bring it. */
  let reachedUnknown = $derived(
    graph.selectedReached !== "" &&
      graph.reached !== undefined &&
      !graph.refreshing &&
      graph.selectedThing === undefined,
  );
  let onlyReached = $derived(reachedOn(graph.query));
  /** What the filter found, in words. */
  let found = $derived.by(() => {
    const nodes = graph.matches?.size ?? 0;
    const things = graph.reachedMatches?.size ?? 0;
    if (onlyReached) return `${String(things)} reached through hosts`;
    const said = `${String(nodes)} ${nodes === 1 ? "node" : "nodes"}`;
    if (things === 0) return `${said} ${nodes === 1 ? "matches" : "match"}`;
    return `${said} and ${String(things)} reached through hosts match`;
  });

  let errorText = $derived(
    graph.failure === undefined
      ? ""
      : `${graph.failure.route}\nstatus: ${graph.failure.status}${graph.failure.tag === "" ? "" : ` (${graph.failure.tag})`}\n${graph.failure.detail}`,
  );
  /** A failure's details, as Copy error details copies them. */
  const detailsOf = (failure: SurfaceFailure | undefined): string =>
    failure === undefined
      ? ""
      : `${failure.route}\nstatus: ${failure.status}${failure.tag === "" ? "" : ` (${failure.tag})`}\n${failure.detail}`;
  let refreshErrorText = $derived(detailsOf(graph.refreshFailure));
  let assetsErrorText = $derived(detailsOf(graph.assetsFailure));
  let reachedErrorText = $derived(detailsOf(graph.reachedFailure));
  let switchErrorText = $derived(detailsOf(graph.switchFailure?.failure));

  /** "bit's server answered 409", or that it did not answer at all. */
  const answeredText = (failure: SurfaceFailure | undefined): string =>
    failure === undefined || failure.status === "no answer"
      ? "bit's server did not answer"
      : `bit's server answered ${failure.status}`;

  const pickGoal = (id: string): void => {
    void graph.chooseGoal(id);
  };

  /** Opens the goal picker (F3c's Pick a goal), as a press on its trigger would. */
  const openPicker = (): void => {
    pickerHost
      ?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
      ?.click();
  };

  const rowIndex = (id: string): number =>
    rows.findIndex((row) => row.id === id);

  /** Scrolls a row into the window and puts the focus on it. */
  async function focusRow(id: string): Promise<void> {
    cursor = id;
    const index = rowIndex(id);
    if (index === -1) return;
    if (scroller !== undefined) {
      const height = viewport > 0 ? viewport : UNMEASURED;
      if (topOf(index) < scroller.scrollTop) scroller.scrollTop = topOf(index);
      else if (topOf(index + 1) > scroller.scrollTop + height)
        scroller.scrollTop = topOf(index + 1) - height;
      scrollTop = scroller.scrollTop;
    }
    await tick();
    const element = [
      ...(scroller?.querySelectorAll<HTMLElement>("[data-node]") ?? []),
    ].find((each) => each.dataset["node"] === id);
    element?.focus();
  }

  /**
   * The row that holds the cursor can leave under it: with "Not covered" on, an Include
   * takes its row out of the list. The cursor then goes to the next row that stayed (the
   * last one before it when none follows), so ↑ ↓ go on from where the operator was, and
   * the keyboard focus goes with it if the leaving row had it. With no row left, the focus
   * goes to Clear filters.
   */
  let rowsBefore: readonly Row[] = [];
  $effect.pre(() => {
    const now = rows;
    untrack(() => {
      const before = rowsBefore;
      rowsBefore = now;
      if (cursor === "") return;
      const stayed = new Set(now.map((row) => row.id));
      if (stayed.has(cursor)) return;
      const at = before.findIndex((row) => row.id === cursor);
      if (at === -1) return;
      const isHere = (row: Row): boolean => stayed.has(row.id);
      const next =
        before.slice(at + 1).find(isHere) ??
        before.slice(0, at).findLast(isHere);
      // The rows are still drawn as they were: the focus has not been dropped yet.
      const held =
        document.activeElement?.closest<HTMLElement>(".row")?.dataset[
          "node"
        ] === cursor;
      cursor = next?.id ?? "";
      if (!held) return;
      if (next !== undefined) void focusRow(next.id);
      else void tick().then(() => clearFilters?.focus());
    });
  });

  /**
   * A row's Exclude or Include. The focus goes to the row, where ↑ ↓ → ← work: the button
   * is the row's, and it can change its words or leave with the row.
   */
  function labelRow(row: NodeRow, action: ScopeAction): void {
    void focusRow(row.id);
    void app.labelScope(action.draft);
  }

  /**
   * ↑ ↓ from a scope control in the sheet: the list goes on from the open node, and the
   * sheet with it. When that node's own row has just left the list (a filter it no longer
   * matches), ↓ takes the row that followed it, which is where the cursor waits.
   */
  function onSheetArrow(event: KeyboardEvent): void {
    const open = rowIndex(graph.selectedNode?.nodeId ?? "");
    const from = open === -1 ? focusIndex : open;
    const up = event.key === "ArrowUp";
    const step = up ? -1 : open === -1 ? 0 : 1;
    const at = Math.max(0, Math.min(rows.length - 1, from + step));
    // The sheet is always a node's: a "+N more" row is stepped over.
    const isNode = (row: Row): row is NodeRow => row.kind === "node";
    const next = up
      ? rows.slice(0, at + 1).findLast(isNode)
      : rows.slice(at).find(isNode);
    if (next === undefined) return;
    event.preventDefault();
    openSheet(next);
  }

  /**
   * The rows change under a reader: a live re-read that adds or takes a row above the one
   * they are on leaves it where it was on screen. That is the cursor's row while it is in
   * view, or else the one at the top of a scrolled list. A new filter is a new list, and is
   * left as it lands.
   */
  let anchored: {
    readonly rows: readonly Row[];
    readonly tops: readonly number[];
    readonly query: string;
  } = { rows: [], tops: [0], query: "" };
  $effect.pre(() => {
    const now = { rows, tops, query: graph.query };
    untrack(() => {
      const before = anchored;
      anchored = now;
      if (before.query !== now.query) return;
      const moves = (at: number): number | undefined => {
        const id = before.rows[at]?.id;
        const index = now.rows.findIndex((row) => row.id === id);
        return index === -1
          ? undefined
          : (now.tops[index] ?? 0) - (before.tops[at] ?? 0);
      };
      const on = before.rows.findIndex((row) => row.id === cursor);
      const inView =
        on !== -1 &&
        (before.tops[on + 1] ?? 0) > scrollTop &&
        (before.tops[on] ?? 0) <
          scrollTop + (viewport > 0 ? viewport : UNMEASURED);
      const moved =
        (inView ? moves(on) : undefined) ??
        (scrollTop > 0 ? moves(rowAt(before.tops, scrollTop)) : undefined) ??
        0;
      if (moved === 0) return;
      const target = Math.max(0, scrollTop + moved);
      void tick().then(() => {
        if (scroller === undefined) return;
        scroller.scrollTop = target;
        scrollTop = scroller.scrollTop;
      });
    });
  });

  /** One linked observation, open on the Observations page. */
  const observationPlace = (observationId: string): Place => ({
    kind: "observations",
    targetId: graph.targetId,
    open: observationId,
  });
  const followObservation = (
    observationId: string,
    event: MouseEvent,
  ): void => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, observationPlace(observationId));
  };

  /**
   * Opens the sheet on a row, and puts the keyboard focus on that row: ↑ ↓ then go on from
   * the row the operator pressed, whatever moved the pointer (a mouse focuses it anyway; a
   * touch or an assistive click may not).
   */
  function openSheet(row: NodeRow): void {
    graph.select(row.node.path);
    void focusRow(row.id);
  }

  /** Opens the sheet of one of what was reached, with the focus on its row. */
  function openReached(id: string): void {
    graph.selectReached(id);
    void focusRow(id);
  }

  /** Opens an endpoint's sheet from a way in, with the focus on its row when it has one. */
  function openNode(path: string): void {
    graph.select(path);
    const node = graph.graph.byPath.get(path);
    if (node !== undefined) void focusRow(node.nodeId);
  }

  /**
   * A press on a row, or Enter: a node, or what was reached, opens its sheet; "+N more" and
   * a heading open or close.
   */
  function press(row: Row): void {
    if (row.kind === "node") {
      openSheet(row);
      return;
    }
    if (row.kind === "reached") {
      openReached(row.id);
      return;
    }
    toggle(row);
    void focusRow(row.id);
  }

  function closeSheet(): void {
    const id = graph.selectedNode?.nodeId ?? graph.selectedThing?.id;
    writing = false;
    graph.closeSheet();
    if (id !== undefined) void focusRow(id);
  }

  function toggle(row: Row): void {
    if (row.open === undefined || filtering) return;
    graph.setOpen(row, !row.open);
  }

  function onTableKey(event: KeyboardEvent): void {
    if (event.target instanceof HTMLInputElement) return;
    const index = rowIndex(focusId);
    const row = rows[index];
    if (row === undefined) return;
    const move = (to: number): void => {
      event.preventDefault();
      const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
      if (next === undefined) return;
      void focusRow(next.id);
      // With a sheet open the rows swap what it shows, but never one with a reason half
      // written in it.
      if ((graph.selected === "" && graph.selectedReached === "") || writing)
        return;
      if (next.kind === "node") graph.select(next.node.path);
      else if (next.kind === "reached") graph.selectReached(next.id);
    };
    switch (event.key) {
      case "ArrowDown":
        move(index + 1);
        return;
      case "ArrowUp":
        move(index - 1);
        return;
      case "Home":
        move(0);
        return;
      case "End":
        move(rows.length - 1);
        return;
      case "ArrowRight":
        event.preventDefault();
        if (row.open === false && !filtering) graph.setOpen(row, true);
        else if (row.open === true) move(index + 1);
        return;
      case "ArrowLeft":
        event.preventDefault();
        if (row.open === true && !filtering) graph.setOpen(row, false);
        else if (row.parentId !== null) {
          const parent = rowIndex(row.parentId);
          if (parent !== -1) move(parent);
        }
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        press(row);
        return;
    }
  }

  function onWindowKey(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    const target = event.target;
    const typing =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);
    if (event.key === "/" && !typing) {
      event.preventDefault();
      queryInput?.focus();
      return;
    }
    if (
      (event.key === "ArrowDown" || event.key === "ArrowUp") &&
      target instanceof Element &&
      target.closest(".sheet .act") !== null
    ) {
      onSheetArrow(event);
      return;
    }
    if (event.key !== "Escape") return;
    // A dialog or a menu above the page owns its own Esc.
    if (document.querySelector("dialog[open], [role='dialog']") !== null)
      return;
    if (graph.selected !== "" || graph.selectedReached !== "") {
      event.preventDefault();
      closeSheet();
      return;
    }
    if (graph.query !== "" && (!typing || target === queryInput)) {
      event.preventDefault();
      graph.query = "";
    }
  }

  /** A press on empty space closes the sheet (G1 S3). */
  function onPagePress(event: MouseEvent): void {
    if (graph.selected === "" && graph.selectedReached === "") return;
    if (writing || !(event.target instanceof Element)) return;
    if (
      event.target.closest(
        ".row, .sheet, button, input, a, label, [role='menu']",
      ) !== null
    )
      return;
    closeSheet();
  }

  /** Every positive of the view, on the Observations page: where the unplaced ones are. */
  const observationsPlace = $derived<Place>({
    kind: "observations",
    targetId: graph.targetId,
  });

  /** The segment the operator asked to take out of a template, until they answer. */
  let takingOut = $state<
    { readonly template: NodeTemplate; readonly segment: string } | undefined
  >(undefined);
  /** What the question says of it: the path it gets, and how much moves. */
  let takeOutPath = $derived(
    takingOut === undefined
      ? ""
      : `${takingOut.template.name.slice(0, takingOut.template.name.lastIndexOf("/"))}/${takingOut.segment}`,
  );
  let takeOutAssets = $derived(
    takingOut?.template.members.find(
      (member) => member.segment === takingOut?.segment,
    )?.assets ?? 0,
  );

  async function takeOut(): Promise<void> {
    if (takingOut === undefined) return;
    await graph.takeOut(takingOut.template.path, takingOut.segment);
    // Refused or not, the question is answered: the sheet says why it was refused.
    takingOut = undefined;
  }

  const goToGoals = (): void => {
    app.toSection("goals");
  };
</script>

<svelte:window onkeydown={onWindowKey} />

{#snippet goalChip()}
  {#if goalName !== ""}
    <span class="goal-chip">
      <IconGoal width="10" height="10" aria-hidden="true" />
      {graph.wholeTarget ? "whole target" : goalName}
    </span>
  {/if}
{/snippet}

{#snippet countCellView(row: NodeRow, column: Column)}
  {@const cell = countCell(row.node, column, graph.counts, row.open === false)}
  {#if graph.countsPending}
    <!-- The chosen goal's tree has not landed: no figure, not even another view's. -->
    <span
      class={["cell", "num", column, "pending"]}
      role="gridcell"
      aria-busy="true"
      aria-label="loading"><span class="bone cell-bone"></span></span
    >
  {:else}
    <span class={["cell", "num", column]} role="gridcell">
      {#if cell.own === 0 && cell.inside === 0}
        <span class="zero" aria-label="0">·</span>
      {/if}
      {#if cell.own > 0}<span class={["own", column === "q" && "warn"]}
          >{cell.own}</span
        >{/if}
      {#if cell.inside > 0}<span
          class="inside"
          title={`${String(cell.inside)} more inside`}
          aria-label={`${String(cell.inside)} more inside`}>+{cell.inside}</span
        >{/if}
    </span>
  {/if}
{/snippet}

<!-- A node's parameters with nothing counted on them, behind one row: a press, Enter or →
     opens it, and they follow it. -->
{#snippet moreRow(row: MoreRow, index: number, out: boolean)}
  <div
    class={["row", "more", out && "away"]}
    style:top={out ? `${String(topOf(index))}px` : null}
    role="row"
    aria-level={row.depth + 1}
    aria-rowindex={index + 2}
    aria-posinset={siblings.places.get(row.id)}
    aria-setsize={siblings.sizes.get(row.parentId)}
    aria-expanded={row.open}
    tabindex={focusId === row.id ? 0 : -1}
    data-node={row.id}
    title="Parameters with no open question, unfinished intent or positive on them"
    onclick={() => press(row)}
    onfocus={() => (cursor = row.id)}
  >
    <span
      class="cell node"
      role="gridcell"
      style:padding-left="{8 + 18 * row.depth}px"
    >
      <span class="chevron" aria-hidden="true">
        {#if row.open}
          <IconAngleDown width="12" height="12" />
        {:else}
          <IconAngleRight width="12" height="12" />
        {/if}
      </span>
      <span class="more-text"
        >+{row.count} more {row.count === 1 ? "parameter" : "parameters"}</span
      >
    </span>
  </div>
{/snippet}

<!-- "Reached through this host 3", which also names the columns of the rows under it: Q,
     Positives and Int say nothing of those. -->
{#snippet headingRow(row: HeadingRow, index: number, out: boolean)}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class={["row", "heading", out && "away"]}
    style:top={out ? `${String(topOf(index))}px` : null}
    style:height="{heightOf(row)}px"
    role="row"
    aria-level={row.depth + 1}
    aria-rowindex={index + 2}
    aria-posinset={siblings.places.get(row.id)}
    aria-setsize={siblings.sizes.get(row.parentId)}
    aria-expanded={row.open}
    tabindex={focusId === row.id ? 0 : -1}
    data-node={row.id}
    onclick={() => press(row)}
    onfocus={() => (cursor = row.id)}
  >
    <span
      class="cell node"
      role="gridcell"
      style:padding-left="{8 + 18 * row.depth}px"
    >
      <span class="chevron" aria-hidden="true">
        {#if row.open}
          <IconAngleDown width="12" height="12" />
        {:else}
          <IconAngleRight width="12" height="12" />
        {/if}
      </span>
      <span class="heading-text"
        >Reached through this {row.behind}
        <b>{row.count}</b></span
      >
    </span>
    {#if row.behind === "host" && !narrow}
      <span class="cell kind" role="gridcell">Kind</span>
      <span class="cell address" role="gridcell">Address</span>
      <span class="cell status" role="gridcell">Status</span>
      <span class="cell impact" role="gridcell">Impact</span>
      <span class="cell agents" role="gridcell">Agents may</span>
    {/if}
  </div>
{/snippet}

<!-- One service or file server. What is said of it is the chosen goal's: while that is being
     read nothing is, and one only another goal recorded says so instead. What agents may do
     with it is the target's, so that stands in every row. -->
{#snippet reachedRow(row: ReachedRow, index: number, out: boolean)}
  {@const thing = row.thing}
  {@const view = thing.view}
  {@const ways = rowWaysIn(thing)}
  {@const selected = graph.selectedReached === row.id}
  {@const known = !graph.reachedPending}
  {@const held = heldLabel(view.permission.holds)}
  {@const why = whyHeld(thing, graph.reachedGraph)}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class={[
      "row",
      "reached",
      selected && "selected",
      row.role === "context" && "context",
      out && "away",
    ]}
    style:top={out ? `${String(topOf(index))}px` : null}
    style:height="{heightOf(row)}px"
    role="row"
    aria-level={row.depth + 1}
    aria-rowindex={index + 2}
    aria-posinset={siblings.places.get(row.id)}
    aria-setsize={siblings.sizes.get(row.parentId)}
    aria-selected={selected}
    tabindex={focusId === row.id ? 0 : -1}
    data-node={row.id}
    onclick={() => press(row)}
    onfocus={() => (cursor = row.id)}
  >
    <span
      class="cell node"
      role="gridcell"
      style:padding-left="{10 + 18 * row.depth}px"
    >
      <ReachedArrow />
      <span class="lines">
        <span class="line">
          <span class="thing-name" title={view.name}>{view.name}</span>
          {#if thing.scope !== undefined}<span class={["scope", thing.scope]}
              >{SCOPE_CHIP_LABELS[thing.scope]}</span
            >{/if}
          {#if known && view.status === null}<span
              class="other-goal"
              title={OTHER_GOAL}>{OTHER_GOAL}</span
            >{/if}
          {#if narrow && known && view.impact === "demonstrated"}<ReachedMark
              impact={view.impact}
              short
            />{/if}
        </span>
        {#if ways.named.length > 0}
          <span class="line via">
            <span class="via-word">via</span>
            {#each ways.named as path, at (path)}
              {#if at > 0}{" "}<span aria-hidden="true">·</span>{/if}
              <a
                href={openedAt({ node: path })}
                title={path}
                tabindex="-1"
                onclick={(event) => {
                  event.stopPropagation();
                  if (!routedInApp(event)) return;
                  event.preventDefault();
                  openNode(path);
                }}>{wayInText(path)}</a
              >
            {/each}
            {#if ways.more.length > 0}<span
                class="more-ways"
                title={ways.more.map(wayInText).join("\n")}
                >+{ways.more.length} more</span
              >{/if}
          </span>
        {/if}
      </span>
    </span>
    {#if !narrow}
      <span class="cell kind" role="gridcell">{KIND_WORDS[view.kind]}</span>
      <span class="cell address" role="gridcell">
        {#if view.address !== null}<span class="mono" title={view.address}
            >{view.address}</span
          >{:else if view.kind === "internal_service"}address unknown{/if}
      </span>
    {/if}
    <span class="cell status" role="gridcell">
      {#if known}
        {#if view.status !== null}<ReachedMark status={view.status} />{/if}
      {:else}
        {@render unsaid()}
      {/if}
    </span>
    {#if !narrow}
      <span class="cell impact" role="gridcell">
        {#if known}
          {#if view.impact !== null}<ReachedMark impact={view.impact} />{/if}
        {:else}
          {@render unsaid()}
        {/if}
      </span>
    {/if}
    <span
      class="cell agents"
      role="gridcell"
      title={`Agents may: ${held}${why === "" ? "" : `, ${why}`}`}
    >
      <span class="held"
        >{#if narrow}<span class="visually-hidden"
            >Agents may:
          </span>{/if}{held}</span
      >
      {#if !narrow && why !== ""}<span class="why">{why}</span>{/if}
    </span>
  </div>
{/snippet}

{#snippet unsaid()}
  {#if graph.reachedFailure === undefined}
    <span class="bone cell-bone" role="img" aria-label="loading"></span>
  {:else}
    <span title="Not known">–</span>
  {/if}
{/snippet}

{#snippet tableHead()}
  <div class="head" role="row" aria-rowindex="1">
    <span class="cell node" role="columnheader">Node {@render goalChip()}</span>
    {#each columns as column (column)}
      <span
        class={["cell", "num", column]}
        role="columnheader"
        title={COLUMN_TITLES[column]}>{COLUMN_LABELS[column]}</span
      >
    {/each}
  </div>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="page" onclick={onPagePress}>
  <header class="page-head">
    <div class="titles">
      <h1>Surface graph</h1>
      <span class="size">
        {#if graph.readState === "ready"}
          {sizeText(graph.graph)}
        {:else if graph.readState === "failed"}
          {graph.targetName}
        {/if}
      </span>
    </div>
    <div class="actions">
      <span class="picker" bind:this={pickerHost}>
        <MenuButton
          items={pickerItems}
          label="Goal"
          onpick={pickGoal}
          triggerClass="goal-trigger"
          align="end"
          width={300}
          heading={graph.goals.length > 0 ? { label: "One goal" } : undefined}
          disabled={graph.readState !== "ready"}
        >
          {#snippet trigger()}
            <IconGoal width="13" height="13" aria-hidden="true" />
            <span class="trigger-label">Goal</span>
            <span class="trigger-goal">{goalName}</span>
            <IconAngleDown width="12" height="12" aria-hidden="true" />
          {/snippet}
        </MenuButton>
      </span>
      <button
        type="button"
        class="refresh"
        onclick={() => void graph.refresh()}
        disabled={graph.refreshing || graph.readState === "loading"}
        title="Read the tree's counts and the open node's records again"
      >
        <IconRefresh
          class={graph.refreshing ? "spin" : ""}
          width="12"
          height="12"
          aria-hidden="true"
        />Refresh
      </button>
      <span class="link"
        ><CopyButton
          text={pageLink}
          label="Copy link to this view"
          glyph="link"
        /></span
      >
    </div>
  </header>

  <div class="query-row">
    <SurfaceQuery
      bind:value={graph.query}
      bind:input={queryInput}
      onkeydown={(event) => {
        if (event.key === "Enter") event.preventDefault();
      }}
    />
    <button
      type="button"
      class="clear"
      disabled={graph.query === ""}
      onclick={() => (graph.query = "")}>Clear</button
    >
  </div>

  <div class="chip-row">
    <div class="chips" role="group" aria-label="Quick filters">
      {#each CHIPS as chip (chip.has)}
        {@const on = hasToken(graph.query, chip.has)}
        <button
          type="button"
          class={["chip", on && "on"]}
          aria-pressed={on}
          onclick={() => (graph.query = toggleHas(graph.query, chip.has))}
        >
          <span class={["mark", chip.has]} aria-hidden="true"
            >{chip.has === "question" ? "?" : ""}</span
          >{chip.label}
        </button>
      {/each}
    </div>
    <div class="chips reached-chip" role="group" aria-label="Reached filter">
      <button
        type="button"
        class={["chip", onlyReached && "on"]}
        aria-pressed={onlyReached}
        onclick={() => (graph.query = toggleReached(graph.query))}
      >
        {#if onlyReached}<IconCheck
            width="10"
            height="10"
            aria-hidden="true"
          />{/if}
        <ReachedArrow />
        Reached through hosts
        {#if graph.reached === undefined}
          <span class="tally" title="Not known yet">–</span>
        {:else}
          <span class="tally">{graph.reachedGraph.byId.size}</span>
        {/if}
      </button>
    </div>
    <!-- The scope filters (round estate): one at a time, each with the count of assets
         under it — the node's own assets, each by its own state. The dashed one is the
         group nothing covers, which is the one that waits for a decision. While the assets
         are not known the count is a dash, never 0. -->
    <div class="chips scope-chips" role="group" aria-label="Scope filters">
      {#each SCOPE_CHIPS as chip (chip.value)}
        {@const on = scopeOn === chip.value}
        <button
          type="button"
          class={["chip", on && "on", chip.chip === "uncovered" && "dashed"]}
          aria-pressed={on}
          data-scope={chip.value}
          onclick={() => (graph.query = toggleScope(graph.query, chip.value))}
        >
          {chip.label}
          {#if graph.tally === undefined}
            <span class="tally" title="Not known yet">–</span>
          {:else}
            <span class="tally">{graph.tally[chip.chip]}</span>
          {/if}
        </button>
      {/each}
    </div>
    <!-- The chip alone says its own count. -->
    {#if filtering && graph.readState === "ready" && !graph.countsPending && !scopeUnknown && !(onlyReached && tokens.length === 1)}
      <span class="summary" role="status"
        >{found} · {tokens.length}
        {tokens.length === 1 ? "filter" : "filters"}</span
      >
    {/if}
  </div>

  <div class="main">
    {#if graph.refreshFailure !== undefined && graph.readState === "ready"}
      <div class="refresh-bar" role="alert">
        <IconWarning width="13" height="13" aria-hidden="true" />
        <span
          >Refresh didn't work: {answeredText(graph.refreshFailure)}. {graph
            .refreshFailure.detail} The tree below is from the last read.</span
        >
        <CopyButton
          text={refreshErrorText}
          label="Copy error details"
          words="Copy error details"
        />
      </div>
    {/if}

    <!-- Only the assets failed: the tree below stands, and says what it cannot show. -->
    {#if graph.assetsFailure !== undefined && graph.readState === "ready"}
      <div class="refresh-bar assets-bar" role="alert">
        <IconWarning width="13" height="13" aria-hidden="true" />
        <span
          >The assets couldn't be read: {answeredText(graph.assetsFailure)}. {graph
            .assetsFailure.detail} The scope filters have no counts, and each row
          below shows only its host's scope.</span
        >
        <Button
          size="sm"
          disabled={graph.refreshing}
          onclick={() => void graph.refresh()}>Try again</Button
        >
        <CopyButton
          text={assetsErrorText}
          label="Copy error details"
          words="Copy error details"
        />
      </div>
    {/if}

    <!-- Only what was reached failed: the tree stands, with the rows of the last read. -->
    {#if graph.reachedFailure !== undefined && graph.readState === "ready"}
      <div class="refresh-bar reached-bar" role="alert">
        <IconWarning width="13" height="13" aria-hidden="true" />
        <span
          >What was reached through hosts couldn't be read: {answeredText(
            graph.reachedFailure,
          )}. {graph.reachedFailure.detail}
          {graph.reached === undefined
            ? "The tree below is without it."
            : "Its rows below are from the last read."}</span
        >
        <Button
          size="sm"
          disabled={graph.refreshing}
          onclick={() => void graph.refresh()}>Try again</Button
        >
        <CopyButton
          text={reachedErrorText}
          label="Copy error details"
          words="Copy error details"
        />
      </div>
    {/if}

    <!-- A link to one this target does not hold: said, and gone with Esc or its button. -->
    {#if reachedUnknown && graph.readState === "ready"}
      <div class="refresh-bar scope-refusal" role="status" data-part="unknown">
        <span
          >This link opens something reached through a host that this target has
          no record of.</span
        >
        <Button size="sm" onclick={closeSheet}>Dismiss</Button>
      </div>
    {/if}

    <!-- A refused Exclude or Include, above the rows it was aimed at: the server refused
         and changed nothing, so the tree below is still right. The sheet shows it too. -->
    {#if app.scopeRefusal !== "" && graph.readState === "ready"}
      <div
        class={[
          "refresh-bar",
          "scope-refusal",
          app.scopeRefusalContradiction && "contradiction",
        ]}
        role="alert"
      >
        <IconWarning width="13" height="13" aria-hidden="true" />
        <span>{app.scopeRefusal}</span>
      </div>
    {/if}

    {#if graph.switchFailure !== undefined && graph.readState === "ready"}
      <div class="refresh-bar switch-bar" role="alert">
        <IconWarning width="13" height="13" aria-hidden="true" />
        <span
          >Switching to {graph.switchFailure.goalTitle} didn't work: {answeredText(
            graph.switchFailure.failure,
          )}. {graph.switchFailure.failure.detail} The numbers below are still for
          {goalName}.</span
        >
        <CopyButton
          text={switchErrorText}
          label="Copy error details"
          words="Copy error details"
        />
      </div>
    {/if}

    {#if graph.readState === "failed"}
      <div class="table">
        {@render tableHead()}
        <div class="failed" role="alert">
          <h2>
            <IconWarning width="16" height="16" aria-hidden="true" />The surface
            graph didn't load
          </h2>
          <p>
            {answeredText(graph.failure)} while reading the graph for {graph.targetName}.
            Agents keep running; their records are saved and will show once the
            page loads.
          </p>
          {#if graph.failure !== undefined && graph.failure.detail !== ""}
            <p class="detail">{graph.failure.detail}</p>
          {/if}
          <div class="failed-actions">
            <Button
              size="sm"
              variant="primary"
              onclick={() => void graph.load()}>Try again</Button
            >
            <CopyButton
              text={errorText}
              label="Copy error details"
              words="Copy error details"
            />
          </div>
        </div>
      </div>
    {:else if graph.readState !== "ready"}
      <div class="table" aria-busy="true">
        <p class="loading" role="status">
          {graph.tree === undefined
            ? "Loading hosts"
            : `Loading ${String(graph.graph.hostIds.length)} hosts`}
        </p>
        {@render tableHead()}
        <div class="skeletons" aria-hidden="true">
          {#each { length: 8 } as _, index (index)}
            <div class="skeleton">
              <span class="bone badge-bone"></span>
              <span
                class="bone name-bone"
                style:width="{140 + ((index * 37) % 90)}px"
              ></span>
            </div>
          {/each}
        </div>
      </div>
    {:else if graph.graph.nodes.length === 0}
      <div class="table">
        {@render tableHead()}
        <div class="empty">
          <h2>Nothing on {graph.targetName} yet</h2>
          <p>
            Nodes appear when agents record what they tested, an endpoint or an
            observation, or when you import the target's scope. Hosts come
            first, then their operations and members.
          </p>
          <div class="ghosts" aria-hidden="true">
            <div class="ghost">
              <span class="ghost-badge">host</span>{" "}<span
                >your-target:443</span
              >
            </div>
            <div class="ghost" style:padding-left="26px">
              <span class="ghost-badge">GET</span>{" "}<span>/an/operation</span
              >
            </div>
            <div class="ghost" style:padding-left="44px">
              <span class="ghost-badge">cookie</span>{" "}<span>a member</span>
            </div>
          </div>
          <Button size="sm" onclick={goToGoals}>Go to Goals</Button>
        </div>
      </div>
    {:else}
      <div class="table" bind:clientWidth={tableWidth}>
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class={["grid", graph.wholeTarget && "whole", narrow && "narrow"]}
          role="treegrid"
          aria-label="Surface tree"
          aria-rowcount={rows.length + 1}
          tabindex="-1"
          onkeydown={onTableKey}
        >
          {@render tableHead()}
          <div
            class="scroller"
            role="rowgroup"
            bind:this={scroller}
            bind:clientHeight={viewport}
            onscroll={() => (scrollTop = scroller?.scrollTop ?? 0)}
          >
            {#if rows.length === 0 && graph.countsPending}
              <p class="no-match" role="status">Reading {goalName}…</p>
            {:else if rows.length === 0 && onlyReached && tokens.length === 1 && graph.reached !== undefined}
              <div class="no-match" data-part="nothing-reached">
                <h2>Nothing reached through a host yet</h2>
                <p>
                  When a bug in a host lets agents reach a service or files
                  behind it, it shows here.
                </p>
                <button
                  type="button"
                  class="clear-filters"
                  bind:this={clearFilters}
                  onclick={() => (graph.query = "")}>Clear filter</button
                >
              </div>
            {:else if rows.length === 0}
              <div class="no-match">
                <p>
                  {scopeUnknown
                    ? "The scope filter needs the assets, and they couldn't be read."
                    : onlyReached && graph.reached === undefined
                      ? "What was reached through hosts couldn't be read."
                      : tokens.length === 1
                        ? "No node matches this filter."
                        : `No node matches these ${String(tokens.length)} filters.`}
                </p>
                <button
                  type="button"
                  class="clear-filters"
                  bind:this={clearFilters}
                  onclick={() => (graph.query = "")}
                  >Clear filters <kbd>Esc</kbd></button
                >
              </div>
            {:else}
              <div class="spacer" style:height="{topOf(first)}px"></div>
              {#each shown as drawn (drawn.row.id)}
                {@const row = drawn.row}
                {#if row.kind === "more"}
                  {@render moreRow(row, drawn.index, drawn.out)}
                {:else if row.kind === "heading"}
                  {@render headingRow(row, drawn.index, drawn.out)}
                {:else if row.kind === "reached"}
                  {@render reachedRow(row, drawn.index, drawn.out)}
                {:else}
                  {@const node = row.node}
                  {@const selected = graph.selected === node.path}
                  {@const action = rowAction(node)}
                  <div
                    class={[
                      "row",
                      selected && "selected",
                      row.role === "match" && "match",
                      row.role === "context" && "context",
                      node.outOfScope && "out",
                      drawn.out && "away",
                    ]}
                    style:top={drawn.out
                      ? `${String(topOf(drawn.index))}px`
                      : null}
                    role="row"
                    aria-level={node.depth + 1}
                    aria-rowindex={drawn.index + 2}
                    aria-posinset={siblings.places.get(node.nodeId)}
                    aria-setsize={siblings.sizes.get(node.parentId)}
                    aria-expanded={row.open}
                    aria-selected={selected}
                    tabindex={focusId === node.nodeId ? 0 : -1}
                    data-node={node.nodeId}
                    onclick={() => press(row)}
                    onfocus={() => (cursor = node.nodeId)}
                  >
                    <span
                      class="cell node"
                      role="gridcell"
                      style:padding-left="{8 + 18 * node.depth}px"
                    >
                      <span class="chevron">
                        {#if row.open !== undefined}
                          <button
                            type="button"
                            tabindex="-1"
                            aria-label={row.open ? "Collapse" : "Expand"}
                            disabled={filtering}
                            onclick={(event) => {
                              event.stopPropagation();
                              toggle(row);
                            }}
                          >
                            {#if row.open}
                              <IconAngleDown
                                width="12"
                                height="12"
                                aria-hidden="true"
                              />
                            {:else}
                              <IconAngleRight
                                width="12"
                                height="12"
                                aria-hidden="true"
                              />
                            {/if}
                          </button>
                        {/if}
                      </span>
                      <SurfaceBadge {node} {selected} />
                      <span
                        class={["name", node.level === "host" && "host-name"]}
                        title={node.level === "host" ? node.name : undefined}
                        >{node.name}</span
                      >
                      {#if node.carries !== null}<span class="carries"
                          >{node.carries}</span
                        >{/if}
                      {#if node.scope !== undefined && node.scopeShown}<span
                          class={[
                            "scope",
                            node.scope,
                            node.ownScope !== undefined && "with-own",
                          ]}>{SCOPE_CHIP_LABELS[node.scope]}</span
                        >{/if}
                      {#if node.ownScope !== undefined}<span
                          class={["scope", "own-scope", node.ownScope]}
                          title={`The host's own asset is labelled by itself: ${SCOPE_CHIP_LABELS[node.ownScope]}. The rest of the host is ${SCOPE_CHIP_LABELS[node.scope ?? "mixed"]}.`}
                          >itself {SCOPE_CHIP_LABELS[node.ownScope]}</span
                        >{/if}
                      {#if node.notSeen}<span
                          class="not-seen"
                          title="Imported from the program's page; no worker has seen it yet"
                          >not yet seen</span
                        >{/if}
                      {#if node.level === "host"}<span class="host-assets"
                          >{assetsText(node.whole.assetsBelow)}</span
                        >{/if}
                      {#if action !== undefined}
                        <button
                          type="button"
                          class="row-act"
                          tabindex="-1"
                          aria-disabled={app.scopeBusy}
                          title={reachOf(node, action)}
                          aria-label={reachOf(node, action)}
                          onclick={(event) => {
                            event.stopPropagation();
                            labelRow(row, action);
                          }}>{action.label}</button
                        >
                      {/if}
                      {#if row.role === "match"}<span
                          class="match-dot"
                          aria-label="matches the filter"
                        ></span>{/if}
                    </span>
                    {#each columns as column (column)}
                      {@render countCellView(row, column)}
                    {/each}
                  </div>
                {/if}
              {/each}
              <div
                class="spacer"
                style:height="{topOf(rows.length) - topOf(last)}px"
              ></div>
            {/if}
          </div>
        </div>
        {#if graph.unplacedPositives > 0}
          <!-- Counted here or nowhere: these positives have no node of their own. -->
          <p class="unplaced">
            <b>{graph.unplacedPositives}</b>
            {graph.unplacedPositives === 1 ? "positive is" : "positives are"} on no
            row: {graph.unplacedPositives === 1 ? "it has" : "they have"} no main
            place on the graph.
            <a
              href={pathOf(observationsPlace)}
              onclick={(event) => {
                if (!routedInApp(event)) return;
                event.preventDefault();
                void applyPlace(app, observationsPlace);
              }}>Open Observations</a
            >
          </p>
        {/if}
        <footer class="legend">
          <span class="legend-text">
            <b>Scope</b> on each host, and on a row that differs from it
            <span class="gap"></span>
            {#if graph.wholeTarget}
              <b>Assets</b> hosts and endpoints <span class="gap"></span>
            {/if}
            <b>Q</b> open questions <span class="gap"></span>
            <b>Positives</b> each at its main place <span class="gap"></span>
            <b>Int</b> unfinished intents <span class="gap"></span>
            <b>+N</b> more inside a closed row
          </span>
          <span class="keys">
            <kbd>↑</kbd> <kbd>↓</kbd> move <kbd>→</kbd> <kbd>←</kbd> open/close
            <kbd>/</kbd> filter
          </span>
        </footer>
      </div>
    {/if}
  </div>

  <!-- The sheet lies over the whole page, header included (S1), and reflows nothing. -->
  {#if graph.selectedNode !== undefined && graph.readState === "ready"}
    {@const node = graph.selectedNode}
    <SurfaceSheet
      {node}
      assetsKnown={graph.assets !== undefined}
      ancestors={ancestorsOf(graph.graph, node.nodeId)}
      wholeTarget={graph.wholeTarget}
      counts={graph.counts?.get(node.path)}
      splitting={graph.splitting}
      splitRefusal={graph.splitRefusal}
      ontakeout={(template, segment) => (takingOut = { template, segment })}
      records={graph.records?.path === node.path &&
      graph.records.goalId === graph.goal &&
      !graph.countsPending
        ? graph.records
        : undefined}
      recordsState={graph.recordsState}
      recordsDetail={graph.recordsDetail}
      constraints={constraintsOn(graph.constraints, node.path)}
      link={nodeLink}
      scopeBusy={app.scopeBusy}
      scopeRefusal={app.scopeRefusal}
      scopeRefusalContradiction={app.scopeRefusalContradiction}
      observationHref={(id) => pathOf(observationPlace(id))}
      onobservation={followObservation}
      onlabel={(draft) => {
        // The cursor is on the open node, wherever it was opened from.
        cursor = node.nodeId;
        void app.labelScope(draft);
      }}
      onselect={(path) => {
        graph.select(path);
        const target = graph.graph.byPath.get(path);
        if (target !== undefined) cursor = target.nodeId;
      }}
      onclose={closeSheet}
      onpickgoal={openPicker}
    />
  {:else if graph.selectedThing !== undefined && graph.readState === "ready"}
    {@const thing = graph.selectedThing}
    {#key thing.id}
      <ReachedSheet
        {thing}
        reached={graph.reachedGraph}
        pending={graph.reachedPending}
        wholeTarget={graph.wholeTarget}
        target={graph.reached?.target ?? {
          option: "report_only",
          lastSet: null,
        }}
        targetId={graph.targetId}
        link={`${origin()}${openedAt({ reached: thing.id })}`}
        bind:writing
        nodeHref={(path) => openedAt({ node: path })}
        reachedHref={(id) => openedAt({ reached: id })}
        observationHref={(id) => pathOf(observationPlace(id))}
        onnode={openNode}
        onreached={openReached}
        onobservation={followObservation}
        onwithdraw={(draft) => graph.withdraw(draft)}
        onoption={(option) => graph.setOption(thing.id, option)}
        onplace={(place) => void applyPlace(app, place)}
        onclose={closeSheet}
      />
    {/key}
  {/if}
</div>

{#if takingOut !== undefined}
  <ConfirmAction
    title={`Take ${takingOut.segment} out?`}
    confirmLabel="Take out"
    workingLabel="Taking out…"
    working={graph.splitting}
    onconfirm={() => void takeOut()}
    oncancel={() => (takingOut = undefined)}
  >
    {#snippet body()}
      <p class="asks">
        <code>{takeOutPath}</code> becomes a node of its own beside
        <code>{takingOut?.template.name}</code>, with the {assetsText(
          takeOutAssets,
        )} recorded under it and what was observed there. What is recorded under it
        later goes there too, and the butler will not merge it again.
      </p>
      <p class="asks">
        Questions, intents, constraints and facts stay on
        <code>{takingOut?.template.name}</code>. Only where nothing else is left
        on a node do its questions and intents move along.
      </p>
    {/snippet}
  </ConfirmAction>
{/if}

<style>
  .page {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .page-head {
    display: flex;
    flex: none;
    align-items: center;
    gap: 12px;
    padding: 14px 20px 10px;
  }
  /* The title is always whole: with a long goal title on a tablet the counts beside it give
     way first (they take only the room that is left), then the goal picker. */
  .titles {
    display: flex;
    flex: 1;
    align-items: baseline;
    gap: 10px;
  }
  h1 {
    margin: 0;
    font: 600 18px/24px var(--font-sans);
    white-space: nowrap;
  }
  .size {
    flex: 1;
    width: 0;
    min-width: 0;
    overflow: hidden;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .picker {
    display: flex;
    min-width: 0;
  }
  .picker :global(.menu-root) {
    min-width: 0;
  }
  .picker :global(.goal-trigger > svg),
  .refresh,
  .link {
    flex: none;
  }
  .picker :global(.goal-trigger) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 340px;
    height: 30px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .picker :global(.goal-trigger:hover) {
    background: var(--overlay-hover);
  }
  .trigger-label {
    color: var(--text-muted);
  }
  .trigger-goal {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .refresh {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .refresh:hover:not(:disabled) {
    background: var(--overlay-hover);
  }
  .refresh:disabled {
    color: var(--text-muted);
    cursor: default;
  }
  .refresh :global(.spin) {
    animation: spin 900ms linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .link :global(.copy) {
    width: 30px;
    height: 30px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
  }
  .query-row {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    padding: 0 20px;
  }
  .clear {
    flex: none;
    height: 26px;
    padding: 0 8px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .clear:hover:not(:disabled) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .clear:disabled {
    color: var(--text-faint);
    cursor: default;
  }
  .chip-row {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 20px 12px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 13px;
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .chip:hover {
    background: var(--overlay-hover);
  }
  .chip.on {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .mark {
    display: inline-block;
    flex: none;
  }
  .mark.question {
    color: var(--state-fg-warning);
    font: 600 12px/1 var(--font-mono);
  }
  .mark.intent {
    width: 7px;
    height: 7px;
    border: 1.5px solid currentColor;
    transform: rotate(45deg);
  }
  .mark.observation {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }
  .mark.nothing {
    width: 7px;
    height: 7px;
    border: 1px dashed currentColor;
    border-radius: 50%;
  }
  .chip.dashed {
    border-style: dashed;
  }
  .tally {
    color: var(--text-muted);
    font: 500 11px/16px var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .chip.on .tally {
    color: var(--text-base);
  }
  /* A hairline between the groups of chips, where they share a line. */
  .scope-chips,
  .reached-chip {
    padding-left: 10px;
    border-left: 1px solid var(--border-muted);
  }
  .summary {
    margin-left: auto;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 8px;
    min-height: 0;
    padding: 0 20px 16px;
  }
  .refresh-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--state-border-danger);
    border-radius: 6px;
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
    font: 400 12px/16px var(--font-sans);
  }
  .refresh-bar span {
    flex: 1;
  }
  /* A refused scope change is an answer, not a fault: plain, except the contradiction. */
  .scope-refusal:not(.contradiction) {
    border-color: var(--border-strong);
    background: var(--bg-layer-01);
    color: var(--text-base);
  }
  .table {
    container: surface-table / inline-size;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-base);
    outline: none;
  }
  .head {
    display: flex;
    flex: none;
    align-items: center;
    height: 32px;
    padding-right: 12px;
    border-bottom: 1px solid var(--border-base);
    background: var(--bg-deep);
    color: var(--text-muted);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .head .cell.node {
    gap: 8px;
    padding-left: 30px;
  }
  .goal-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 260px;
    height: 18px;
    padding: 0 6px;
    overflow: hidden;
    border: 1px solid var(--border-strong);
    border-radius: 9px;
    color: var(--text-muted);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0;
    text-overflow: ellipsis;
    text-transform: none;
    white-space: nowrap;
  }
  .grid {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    outline: none;
  }
  .scroller {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    /* The page keeps the row at the top of the view itself, with the rows it does not draw. */
    overflow-anchor: none;
  }
  /* The focused row, scrolled out of the window: drawn at its own place, out of the flow. */
  .row.away {
    position: absolute;
    right: 0;
    left: 0;
  }
  .cell-bone {
    display: inline-block;
    width: 18px;
    height: 8px;
  }
  .row {
    display: flex;
    align-items: center;
    height: 32px;
    padding-right: 12px;
    border-bottom: 1px solid var(--border-muted);
    cursor: pointer;
    outline: none;
  }
  .row:hover {
    background: var(--overlay-hover);
  }
  .row.match {
    background: var(--overlay-hover);
  }
  .row.selected {
    background: var(--bg-layer-02);
    box-shadow: inset 2px 0 0 var(--text-base);
  }
  .row:focus-visible {
    box-shadow: inset 0 0 0 2px var(--border-focus);
  }
  .row.selected:focus-visible {
    box-shadow:
      inset 2px 0 0 var(--text-base),
      inset 0 0 0 2px var(--border-focus);
  }
  .row.context {
    opacity: 0.42;
  }
  .row.out {
    opacity: 0.6;
  }
  /* What was reached through a host: a darker band, a plain name for a mono path. Its five
     columns stand at the right end. */
  .row.heading,
  .row.reached {
    background: var(--bg-deep);
  }
  .row.reached:hover,
  .row.heading:hover {
    background: color-mix(in srgb, var(--bg-deep), var(--overlay-hover));
  }
  .row.reached.selected {
    background: var(--bg-layer-02);
  }
  .row.heading,
  .row.reached .cell {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .row.reached {
    align-items: stretch;
    padding-block: 8px;
  }
  .narrow .row.reached {
    padding-block: 13px;
  }
  .row.reached .cell {
    align-items: flex-start;
  }
  .row.reached .cell.node :global(svg) {
    margin-top: 3px;
  }
  .heading-text b {
    margin-left: 4px;
    color: var(--text-base);
    font: 600 12px/16px var(--font-mono);
  }
  .cell.kind,
  .cell.status {
    flex: none;
    width: 116px;
  }
  .cell.address {
    flex: none;
    width: 132px;
  }
  .cell.impact {
    flex: none;
    width: 160px;
  }
  /* What holds, and why under it. In a narrow row the word alone, at the row's end. */
  .cell.agents {
    flex: none;
    width: 124px;
  }
  .row.reached .cell.agents {
    flex-direction: column;
    align-items: stretch;
    gap: 1px;
  }
  .narrow .cell.agents {
    width: 80px;
    text-align: right;
  }
  .held,
  .why {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .held {
    color: var(--text-base);
    font-weight: 500;
  }
  .cell.address .mono {
    padding-right: 10px;
    overflow: hidden;
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lines {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding-right: 12px;
  }
  .line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 18px;
    white-space: nowrap;
  }
  .thing-name {
    min-width: 6ch;
    overflow: hidden;
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
    text-overflow: ellipsis;
  }
  .line > :global(.mark) {
    flex: none;
  }
  .row.reached .line > :global(.mark svg) {
    margin-top: 0;
  }
  .other-goal {
    min-width: 0;
    overflow: hidden;
    flex-shrink: 4;
    text-overflow: ellipsis;
  }
  .via {
    gap: 5px;
  }
  .via-word,
  .more-ways {
    flex: none;
  }
  .via a {
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    padding-bottom: 2px;
    font: 400 12px/16px var(--font-mono);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-overflow: ellipsis;
    text-underline-offset: 2px;
  }
  .via a:hover {
    text-decoration-color: currentColor;
  }
  .cell {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .cell.node {
    flex: 1;
    gap: 6px;
    overflow: hidden;
  }
  .cell.num {
    flex: none;
    justify-content: flex-end;
    gap: 4px;
    white-space: nowrap;
  }
  .cell.q,
  .cell.int {
    width: 64px;
  }
  .cell.pos,
  .cell.assets {
    width: 88px;
  }
  .chevron {
    display: inline-flex;
    flex: none;
    width: 16px;
    justify-content: center;
  }
  .chevron button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .chevron button:disabled {
    cursor: default;
  }
  .chevron button:hover:not(:disabled) {
    color: var(--icon-base);
  }
  .name {
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/18px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* On a narrow column a host's "not yet seen" gives way first, then its name, down to a
     few characters and its ellipsis. Its asset count never does. */
  .host-name {
    min-width: 5ch;
    font-weight: 500;
  }
  .row.out .name {
    color: var(--text-muted);
    text-decoration: line-through;
  }
  .carries {
    flex: none;
    height: 18px;
    padding: 0 5px;
    border: 1px dashed var(--border-strong);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-mono);
    white-space: nowrap;
  }
  /* The three scope states as three shapes (round estate), as the Estate tab drew them:
     filled is in scope, outlined is excluded on purpose, dashed is covered by nothing. No
     colour: out of scope is not an error. */
  .scope {
    flex: none;
    height: 18px;
    padding: 0 6px;
    border: 1px solid var(--border-strong);
    border-radius: 9px;
    color: var(--text-muted);
    font: 500 10px/16px var(--font-sans);
    letter-spacing: 0.02em;
    white-space: nowrap;
  }
  .scope.in {
    border-color: var(--text-muted);
    background: var(--text-muted);
    color: var(--bg-base);
  }
  .scope.out {
    color: var(--text-base);
  }
  .scope.uncovered,
  .scope.mixed {
    border-style: dashed;
  }
  .not-seen {
    flex: 0 1000 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--text-muted);
    font: italic 400 11px/16px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .host-assets {
    flex: none;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-mono);
    white-space: nowrap;
  }
  /* Exclude or Include: on the row under the pointer, the focused row and the open row.
     Hidden, it takes no room, so a narrow column keeps its names; shown, it sits at the
     right end of the node column and a name that filled the column gives way to it. On a
     touch screen a tap opens the row, and the button with it. */
  .row-act {
    display: none;
    flex: none;
    height: 20px;
    margin-left: auto;
    padding: 0 8px;
    border: 1px solid var(--border-strong);
    border-radius: 5px;
    background: var(--bg-base);
    color: var(--text-base);
    font: 500 11px/16px var(--font-sans);
    cursor: pointer;
  }
  .row:hover .row-act,
  .row:focus .row-act,
  .row.selected .row-act,
  .row-act:focus {
    display: inline-block;
  }
  .row-act:hover:not([aria-disabled="true"]) {
    background: var(--overlay-hover);
  }
  .row-act[aria-disabled="true"] {
    color: var(--text-faint);
    cursor: default;
  }
  /* A narrow table: the count columns keep their numbers and leave the word ("in all",
     "below") to the legend, so a host's name and count get the room. Beside its own
     asset's chip a host's chip goes, and the row's button takes the chips' place while it
     shows — Exclude says the host is in scope, Include that it is not. The sheet has them
     all. */
  @container surface-table (max-width: 620px) {
    .cell.q,
    .cell.int {
      width: 44px;
    }
    .cell.pos {
      width: 68px;
    }
    .cell.assets {
      width: 56px;
    }
    /* The Assets column says it: the host's name gets the room. */
    .whole .host-assets {
      display: none;
    }
    .scope.with-own,
    .row:is(:hover, :focus, .selected):has(.host-assets):has(.row-act) .scope {
      display: none;
    }
  }
  .match-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-base);
  }
  .own {
    color: var(--text-base);
    font: 600 12px/16px var(--font-mono);
  }
  .own.warn {
    color: var(--state-fg-warning);
  }
  .zero {
    color: var(--text-faint);
    font: 500 12px/16px var(--font-sans);
  }
  .inside {
    color: var(--text-muted);
    font: 400 11px/16px var(--font-mono);
  }
  .asks {
    margin: 0;
  }
  .more-text {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .unplaced {
    flex: none;
    margin: 0;
    padding: 7px 14px;
    border-top: 1px solid var(--border-base);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .unplaced b {
    color: var(--text-base);
    font: 600 12px/16px var(--font-mono);
  }
  .unplaced a {
    color: var(--text-base);
    text-underline-offset: 3px;
  }
  .legend {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 4px 16px;
    min-height: 36px;
    padding: 6px 14px;
    border-top: 1px solid var(--border-base);
    background: var(--bg-deep);
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
  }
  .legend b {
    color: var(--text-base);
    font-weight: 600;
  }
  .legend .gap {
    display: inline-block;
    width: 12px;
  }
  kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 3px;
    border: 1px solid var(--border-base);
    border-radius: 3px;
    color: var(--text-muted);
    font: 500 10px/1 var(--font-mono);
  }
  .no-match {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 40px 20px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    text-align: center;
  }
  .no-match p,
  .no-match h2 {
    margin: 0;
  }
  .no-match h2 {
    color: var(--text-base);
    font: 600 15px/22px var(--font-sans);
  }
  .clear-filters {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .loading {
    margin: 0;
    padding: 8px 14px;
    border-bottom: 1px solid var(--border-muted);
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .skeleton {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding-left: 30px;
    border-bottom: 1px solid var(--border-muted);
  }
  .bone {
    height: 10px;
    border-radius: 4px;
    background: var(--bg-layer-02);
    animation: shimmer 1.6s ease-in-out infinite;
  }
  .badge-bone {
    width: 34px;
  }
  @keyframes shimmer {
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .bone {
      animation: none;
    }
  }
  .empty,
  .failed {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
    max-width: 560px;
    margin: 32px auto;
    padding: 0 20px;
  }
  .empty h2,
  .failed h2 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font: 600 15px/22px var(--font-sans);
  }
  .empty p,
  .failed p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .ghosts {
    display: flex;
    flex-direction: column;
    align-self: stretch;
  }
  .ghost {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding-left: 8px;
    border: 1px dashed var(--border-base);
    border-radius: 6px;
    margin-bottom: 4px;
    color: var(--text-faint);
    font: 400 13px/18px var(--font-mono);
  }
  .ghost-badge {
    padding: 0 5px;
    border: 1px dashed var(--border-base);
    border-radius: 4px;
    font: 500 11px/16px var(--font-mono);
  }
  .failed {
    padding: 16px 20px;
    border: 1px solid var(--state-border-danger);
    border-radius: 8px;
    background: var(--state-bg-danger);
  }
  .failed h2 {
    color: var(--state-fg-danger);
  }
  .failed p {
    color: var(--text-base);
  }
  .failed .detail {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-mono);
  }
  .failed-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
</style>
