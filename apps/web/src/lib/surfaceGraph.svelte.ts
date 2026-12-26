/**
 * The Surface graph page's state (SGP): the target's surface tree and the chosen goal's
 * counts, as the server last said, plus where the operator is looking — the goal, the
 * query, the open node, which branches are open.
 *
 * **Its asset figures are live; nothing else is.** Everything is read when the page is
 * opened and when the operator presses Refresh, which re-reads the tree's counts and the
 * open node's records. Besides that, one thing re-reads it: while the page is open, a
 * recorded or imported asset (or a scope change) makes the app call {@link assetsMoved},
 * which reads the tree, the assets and the scope again — so the scope filters' counts, each
 * host's asset count and the header's follow a worker as it records (round estate, UAT
 * item 1). One goal's numbers and the open node's records still wait for Refresh. A merge or a
 * split changes paths all over the tree, so it reads all of it again ({@link treeMoved}), and
 * so does the feed coming back after a gap, which may have missed one.
 *
 * **What was reached through hosts is live too (round contexts3).** It is a read of its own,
 * for the chosen goal: the app has it read again ({@link reachedMoved}) when an observation is
 * recorded, a triage moves or the operator takes a connection back, and Refresh reads it.
 *
 * The goal, the query and the open node are the page's place (`place.ts`): a link and a
 * reload restore them. Which branches are open is not — it is how the operator arranged
 * the look, and it starts as the design says (G0, G6) on every arrival.
 */
import type {
  AssetView,
  ConnectionWithdrawal,
  ConstraintsView,
  GoalSurfaceView,
  GoalView,
  ScopeView,
  ServiceOption,
  SurfaceContextsView,
  SurfaceNodeRecordsView,
  SurfaceTreeView,
} from "@bit/contracts";

import type { Call } from "./client";
import type { AgentFolderHost } from "./agentFolder.svelte";
import {
  WHOLE_TARGET,
  ancestorsOf,
  buildGraph,
  constrainedPaths,
  defaultGoalOf,
  goalCountsOf,
  initialExpanded,
  matchesOf,
  moreIdOf,
  nodeCountsOf,
  rowsOf,
  scopeTally,
  type GoalCounts,
  type Graph,
  type NodeCounts,
  type Row,
  type ScopeTally,
} from "./surfaceGraph";
import {
  buildReached,
  headingIdOf,
  reachedMatches,
  type ReachedGraph,
} from "./surfaceReached";
import { refusedPick } from "./targetOption.svelte";

export type SurfaceReadState = "idle" | "loading" | "ready" | "failed";

/** What a failed read says: the status bit answered and its sentence. */
export interface SurfaceFailure {
  /** `503`, or `no answer` when no server answered. */
  readonly status: string;
  /** What was being read, as a route. */
  readonly route: string;
  readonly detail: string;
  /** The error's tag, when the server named one. */
  readonly tag: string;
}

/** The status a refusal's tag carries over HTTP, as the contract declares it. */
const STATUS_OF: Readonly<Record<string, string>> = {
  TargetUnavailable: "409",
  TargetNotFound: "404",
  GoalNotFound: "404",
  SurfacePathUnknown: "404",
  Unauthenticated: "401",
};

type AnyCall<A> = Call<A, object & { readonly _tag: string }>;

/** What the page needs of the app. */
export interface SurfaceGraphHost extends AgentFolderHost {
  /** The open target's name, for the failure's sentence. */
  readonly targetName: string;
}

export class SurfaceGraphState {
  readonly #host: SurfaceGraphHost;

  constructor(host: SurfaceGraphHost) {
    this.#host = host;
  }

  targetId = $state("");
  tree = $state<SurfaceTreeView | undefined>(undefined);
  scope = $state<ScopeView | undefined>(undefined);
  /**
   * The target's assets, each naming its node and carrying its scope state and its
   * provenance (round estate). Like the scope, they only mark rows: a failed read leaves
   * the tree readable, without chips. **Undefined until one read of them has answered**, so
   * the page never shows "0 in scope" for a target whose assets it does not know.
   */
  assets = $state<readonly AssetView[] | undefined>(undefined);
  /**
   * Why the assets could not be read while the tree could: set while {@link assets} is
   * undefined for that reason, and gone with the first read of them that answers.
   */
  assetsFailure = $state<SurfaceFailure | undefined>(undefined);
  /** Bumped by each quiet re-read, so only the last one asked for lands. */
  #movedTicket = 0;
  /**
   * Bumped each time the page is emptied. Leaving a target and coming back makes its id the
   * same again, so a read asks this too before it lands (round display, review 1 L4).
   */
  #visit = 0;
  /**
   * The assets moved while a first read or a Refresh was out: that read may have been
   * answered before the change, so one quiet re-read follows it ({@link #readMoved}).
   */
  #movedMeanwhile = false;
  /** The same for a merge or a split: one whole re-read follows. */
  #treeMovedMeanwhile = false;
  constraints = $state<ConstraintsView | undefined>(undefined);
  goals = $state<readonly GoalView[]>([]);
  /** The chosen goal's tree, once read. */
  goalTree = $state<GoalSurfaceView | undefined>(undefined);
  /** `""` until the goals are read, then a goal id or {@link WHOLE_TARGET}. */
  goal = $state("");
  /** The goal a link asked for, kept until the goals are read. */
  #askedGoal = "";
  query = $state("");
  /** The open node's path, or "". */
  selected = $state("");
  /**
   * What was reached through the target's hosts, as the chosen goal reads it. While a goal
   * switch reads, it is still the last goal's ({@link reachedPending}): what there is and
   * where it stands is the target's, only what is said of each differs.
   */
  reached = $state.raw<SurfaceContextsView | undefined>(undefined);
  /** Why the last read of it failed; gone with the next one that answers. */
  reachedFailure = $state<SurfaceFailure | undefined>(undefined);
  /** The reads of it, numbered: an answer older than the one on screen is dropped. */
  #reachedAsked = 0;
  #reachedLanded = 0;
  /** It moved during the first read, which may have been answered before the change. */
  #reachedMovedMeanwhile = false;
  /** The open one of what was reached, while no read holds it: its rows open when one does. */
  #awaited = "";
  /** The open one's id, or "". A node or one of these is open, never both. */
  selectedReached = $state("");
  /** The node ids whose children are drawn, and the headings that are not as they start. */
  expanded = $state<ReadonlySet<string>>(new Set());
  readState = $state<SurfaceReadState>("idle");
  /** Why the first read failed; undefined when it did not. */
  failure = $state<SurfaceFailure | undefined>(undefined);
  /** Why a Refresh, or the last live re-read, failed while a tree was on screen. */
  refreshFailure = $state<SurfaceFailure | undefined>(undefined);
  /**
   * Why the last goal switch failed: the goal it was for, and the read's failure. The page
   * is back on a goal whose tree is in hand — the one it showed before, as a rule — under
   * that goal's own name.
   */
  switchFailure = $state<
    { readonly goalTitle: string; readonly failure: SurfaceFailure } | undefined
  >(undefined);
  /** The goal whose numbers are on screen; {@link goal} differs while a switch reads. */
  #settledGoal = "";
  /** Bumped by each switch, so only the last one asked for lands. */
  #switchTicket = 0;
  /** A Refresh in flight. */
  refreshing = $state(false);
  records = $state<SurfaceNodeRecordsView | undefined>(undefined);
  recordsState = $state<SurfaceReadState>("idle");
  recordsDetail = $state("");
  /** A segment is being taken out of a template. */
  splitting = $state(false);
  /** Why the last one was not taken out, or "". */
  splitRefusal = $state("");

  /** The chosen goal's counts by path; undefined for the whole target (or not yet read). */
  readonly goalCounts: GoalCounts | undefined = $derived(
    this.goal !== "" &&
      this.goal !== WHOLE_TARGET &&
      this.goalTree?.goalId === this.goal
      ? goalCountsOf(this.goalTree.nodes)
      : undefined,
  );

  /**
   * One goal is chosen but its tree has not landed: its count cells show the loading
   * state, never another view's figures (the whole target's, or the last goal's).
   */
  readonly countsPending: boolean = $derived(
    this.goal !== "" &&
      this.goal !== WHOLE_TARGET &&
      this.goalCounts === undefined,
  );

  readonly #wholeCounts: NodeCounts = $derived(
    nodeCountsOf(this.tree?.counts ?? []),
  );

  /** What the rows count, in either view; undefined while the chosen goal's is being read. */
  readonly counts: NodeCounts | undefined = $derived(
    this.countsPending
      ? undefined
      : this.goalTree !== undefined && this.goalCounts !== undefined
        ? nodeCountsOf(this.goalTree.counts)
        : this.#wholeCounts,
  );

  /** The view's positives that are on no row. */
  readonly unplacedPositives: number = $derived(
    this.countsPending
      ? 0
      : this.goalCounts !== undefined
        ? (this.goalTree?.unplacedPositives ?? 0)
        : (this.tree?.unplacedPositives ?? 0),
  );

  readonly graph: Graph = $derived(
    buildGraph(this.tree?.nodes ?? [], {
      goal: this.goalCounts,
      // While a goal is being read, the whole target's say which members have something.
      counts: this.counts ?? this.#wholeCounts,
      scope: this.scope,
      constraintPaths: constrainedPaths(this.constraints),
      assets: this.assets,
    }),
  );

  /** How many assets each scope filter holds: what its chip shows. Undefined when unknown. */
  readonly tally: ScopeTally | undefined = $derived(
    this.assets === undefined ? undefined : scopeTally(this.assets),
  );

  readonly wholeTarget: boolean = $derived(this.goal === WHOLE_TARGET);

  readonly matches: ReadonlySet<string> | undefined = $derived(
    matchesOf(this.graph, this.query, this.goalCounts, this.counts),
  );

  /** What was reached, under the tree's hosts. */
  readonly reachedGraph: ReachedGraph = $derived(
    buildReached(this.reached, this.graph, this.scope),
  );

  /** The rows there are the last goal's: nothing is said of them until this goal's land. */
  readonly reachedPending: boolean = $derived(
    this.reached !== undefined &&
      this.reached.goalId !== (this.wholeTarget ? null : this.goal),
  );

  readonly reachedMatches: ReadonlySet<string> | undefined = $derived(
    reachedMatches(this.reachedGraph, this.query),
  );

  readonly rows = $derived(
    rowsOf(
      this.graph,
      this.expanded,
      this.matches,
      this.reachedGraph,
      this.reachedMatches,
    ),
  );

  /** The open one of what was reached, when the target has it. */
  readonly selectedThing = $derived(
    this.reachedGraph.byId.get(this.selectedReached),
  );

  /** The open node, when the tree has it. */
  readonly selectedNode = $derived(
    this.selected === "" ? undefined : this.graph.byPath.get(this.selected),
  );

  /** The chosen goal, when it is one. */
  readonly goalView = $derived(
    this.goals.find((each) => each.goalId === this.goal),
  );

  /** The open target's name, for the failure's sentence and the header. */
  get targetName(): string {
    return this.#host.targetName;
  }

  clear(): void {
    this.targetId = "";
    this.tree = undefined;
    this.scope = undefined;
    this.assets = undefined;
    this.assetsFailure = undefined;
    this.#movedTicket += 1;
    this.#visit += 1;
    this.#movedMeanwhile = false;
    this.#treeMovedMeanwhile = false;
    this.splitting = false;
    this.splitRefusal = "";
    this.constraints = undefined;
    this.goals = [];
    this.goalTree = undefined;
    this.goal = "";
    this.#askedGoal = "";
    this.query = "";
    this.selected = "";
    this.selectedReached = "";
    this.reached = undefined;
    this.reachedFailure = undefined;
    this.#reachedMovedMeanwhile = false;
    this.#awaited = "";
    this.expanded = new Set();
    this.readState = "idle";
    this.failure = undefined;
    this.refreshFailure = undefined;
    this.switchFailure = undefined;
    this.#settledGoal = "";
    this.#switchTicket += 1;
    this.refreshing = false;
    this.records = undefined;
    this.recordsState = "idle";
    this.recordsDetail = "";
  }

  /** A call's failure as the page says it; undefined when it answered. */
  #failureOf<A>(call: AnyCall<A>, route: string): SurfaceFailure | undefined {
    if (call._tag === "Ok") return undefined;
    if (call._tag === "Unreachable")
      return {
        status: "no answer",
        route,
        detail: "No server answered at this address.",
        tag: "",
      };
    if (call.error._tag === "Unauthenticated") this.#host.signOut("expired");
    const detail =
      "detail" in call.error && typeof call.error.detail === "string"
        ? call.error.detail
        : "The server refused the read.";
    return {
      status: STATUS_OF[call.error._tag] ?? "an error",
      route,
      detail,
      tag: call.error._tag,
    };
  }

  /**
   * Arrives at the page with what a link (or the page itself) asks for. Reads everything
   * the first time for a target; after that only what the asked-for goal and node need.
   */
  arrive(
    targetId: string,
    asked: {
      readonly goal?: string | undefined;
      readonly query?: string | undefined;
      readonly node?: string | undefined;
      readonly reached?: string | undefined;
    },
  ): void {
    if (this.#host.viewTargetId !== targetId) return;
    const fresh = this.targetId !== targetId || this.readState === "failed";
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    this.query = asked.query ?? "";
    this.selected = asked.node ?? "";
    this.selectedReached = this.selected === "" ? (asked.reached ?? "") : "";
    // Already reading: the read takes what was asked when it lands.
    if (!fresh && this.readState === "loading") {
      if (asked.goal !== undefined) this.#askedGoal = asked.goal;
      return;
    }
    if (fresh) {
      this.#askedGoal = asked.goal ?? "";
      void this.load();
      return;
    }
    const goal = this.#resolveGoal(asked.goal ?? "");
    this.#openToReached(this.selectedReached);
    if (goal !== this.goal) void this.chooseGoal(goal);
    else if (this.selected !== "") {
      this.#openTo(this.selected);
      void this.loadRecords();
    }
  }

  /** A goal id the target holds, the whole target, or the default for anything else. */
  #resolveGoal(asked: string): string {
    if (asked === WHOLE_TARGET) return WHOLE_TARGET;
    if (asked !== "" && this.goals.some((each) => each.goalId === asked))
      return asked;
    return this.goal !== "" && asked === ""
      ? this.goal
      : defaultGoalOf(this.goals);
  }

  /** The first read: tree, goals, scope and constraints, then the goal's tree. */
  async load(): Promise<void> {
    const targetId = this.targetId;
    if (targetId === "" || this.#host.viewTargetId !== targetId) return;
    const visit = this.#visit;
    this.readState = "loading";
    this.#movedMeanwhile = false;
    this.failure = undefined;
    const client = this.#host.client;
    const url = this.#host.serverUrl;
    const [tree, goals, scope, constraints, assets] = await Promise.all([
      client.surface(url, targetId),
      client.goals(url, targetId),
      client.scope(url, targetId),
      client.constraints(url, targetId),
      client.assets(url, targetId),
    ]);
    if (visit !== this.#visit || this.#host.viewTargetId !== targetId) return;
    const failed =
      this.#failureOf(tree, `GET /targets/${targetId}/surface`) ??
      this.#failureOf(goals, `GET /targets/${targetId}/goals`);
    if (failed !== undefined || tree._tag !== "Ok" || goals._tag !== "Ok") {
      this.failure = failed;
      this.readState = "failed";
      return;
    }
    this.tree = tree.value;
    this.goals = goals.value.goals;
    // The scope and the constraints only mark rows: without them the tree still reads.
    this.scope = scope._tag === "Ok" ? scope.value : undefined;
    this.assets = assets._tag === "Ok" ? assets.value.assets : undefined;
    this.assetsFailure = this.#failureOf(
      assets,
      `GET /targets/${targetId}/assets`,
    );
    this.constraints =
      constraints._tag === "Ok" ? constraints.value : undefined;
    this.goal = this.#resolveGoal(this.#askedGoal);
    // What was reached only adds rows: without it the tree still reads, and a bar says so.
    const [read] = await Promise.all([
      this.goal === WHOLE_TARGET
        ? Promise.resolve(undefined)
        : this.#readGoalTree(this.goal),
      this.#readReached(),
    ]);
    if (visit !== this.#visit) return;
    if (read !== undefined) {
      this.failure = read;
      this.readState = "failed";
      return;
    }
    this.#settledGoal = this.goal;
    this.expanded = initialExpanded(this.graph, this.reachedGraph);
    this.readState = "ready";
    this.#readMoved();
    this.#openToReached(this.selectedReached);
    if (this.selected !== "") {
      this.#openTo(this.selected);
      void this.loadRecords();
    }
  }

  /**
   * Reads one goal's tree into {@link goalTree}; the failure when it could not. A tree that
   * lands after the page has moved to another goal is dropped, so {@link goalTree} only
   * ever holds the chosen goal's tree or the one still on screen.
   */
  async #readGoalTree(goalId: string): Promise<SurfaceFailure | undefined> {
    const targetId = this.targetId;
    const call = await this.#host.client.goalSurface(
      this.#host.serverUrl,
      targetId,
      goalId,
    );
    if (this.targetId !== targetId) return undefined;
    const failed = this.#failureOf(
      call,
      `GET /targets/${targetId}/goals/${goalId}/surface`,
    );
    if (call._tag === "Ok" && this.goal === goalId) this.goalTree = call.value;
    return failed;
  }

  /**
   * Reads what was reached through the target's hosts, for the chosen goal. One that fails
   * leaves what was there, and {@link reachedFailure} says why.
   */
  async #readReached(): Promise<void> {
    const goal = this.goal;
    const visit = this.#visit;
    const targetId = this.targetId;
    if (goal === "" || targetId === "") return;
    const asked = (this.#reachedAsked += 1);
    const call = await this.#host.client.surfaceContexts(
      this.#host.serverUrl,
      targetId,
      goal === WHOLE_TARGET ? undefined : goal,
    );
    if (
      visit !== this.#visit ||
      this.goal !== goal ||
      asked < this.#reachedLanded
    )
      return;
    this.#reachedLanded = asked;
    if (call._tag === "Ok") {
      this.reached = call.value;
      this.#openAwaited();
    }
    this.reachedFailure = this.#failureOf(
      call,
      `GET /targets/${targetId}/surface/contexts`,
    );
  }

  /**
   * What was reached moved: an observation came in, a triage was settled, or a connection
   * was taken back. Read again quietly, like {@link assetsMoved}: nothing on screen is
   * cleared. A way in the tree does not hold yet has the tree read again too, so the row
   * has a host to stand under and its link a node to open.
   */
  async reachedMoved(): Promise<void> {
    if (this.readState === "loading") {
      this.#reachedMovedMeanwhile = true;
      return;
    }
    if (this.targetId === "" || this.readState !== "ready") return;
    await this.#readReached();
    const paths = (this.reached?.contexts ?? []).flatMap((each) =>
      [each.behind, ...each.waysIn.map((way) => way.from)].flatMap((from) =>
        "path" in from ? [from.path] : [],
      ),
    );
    if (paths.some((path) => !this.graph.byPath.has(path))) {
      await this.assetsMoved();
      this.#openAwaited();
    }
  }

  /**
   * Takes one observation's part in one way in back. Undefined when it was; otherwise the
   * sentence that says why not, the server's own when it answered.
   */
  async withdraw(draft: ConnectionWithdrawal): Promise<string | undefined> {
    const targetId = this.targetId;
    const call = await this.#host.client.withdrawConnection(
      this.#host.serverUrl,
      targetId,
      draft,
    );
    const failed = this.#failureOf(
      call,
      `POST /targets/${targetId}/surface/contexts/withdraw`,
    );
    if (failed !== undefined)
      return failed.status === "no answer"
        ? "No server answered, so it is not known whether it was withdrawn. Refresh shows it."
        : failed.detail;
    if (this.targetId === targetId) await this.#readReached();
    return undefined;
  }

  /**
   * Sets what agents may do with one of them; null lets it follow the target again (round
   * contexts4). Undefined when it was set, otherwise why not. What the server holds is read
   * again either way.
   */
  async setOption(
    contextId: string,
    option: ServiceOption | null,
  ): Promise<string | undefined> {
    const targetId = this.targetId;
    const call = await this.#host.client.setServicePermission(
      this.#host.serverUrl,
      targetId,
      { contextId, option },
    );
    if (this.targetId === targetId) await this.#readReached();
    return refusedPick(call);
  }

  /**
   * Switches whose numbers the page reads; the open node and the query stay.
   *
   * **A row never shows one goal's numbers under another's name.** While the new goal's
   * tree is read, its name is in the header and its count cells (and the sheet's records)
   * show the loading state ({@link countsPending}). If the read fails, the page goes back to
   * the goal it showed before, under that goal's own name, and says the switch failed
   * ({@link switchFailure}) — unless the tree in hand is no longer that goal's
   * (see {@link #switchFailed}).
   */
  async chooseGoal(goal: string): Promise<void> {
    const ticket = (this.#switchTicket += 1);
    const before = this.#settledGoal;
    const targetId = this.targetId;
    this.goal = goal;
    this.switchFailure = undefined;
    this.#untuck(this.selected);
    void this.#readReached();
    if (goal === WHOLE_TARGET || this.goalTree?.goalId === goal) {
      this.#settledGoal = goal;
      if (this.selected !== "") void this.loadRecords();
      return;
    }
    if (this.selected !== "") this.recordsState = "loading";
    const failed = await this.#readGoalTree(goal);
    if (ticket !== this.#switchTicket || this.targetId !== targetId) return;
    if (failed !== undefined) {
      this.#switchFailed(goal, before, failed);
      // The goal it went back to is read again: this one's may have landed already.
      if (this.goal !== goal) void this.#readReached();
    } else this.#settledGoal = goal;
    this.#untuck(this.selected);
    if (this.selected !== "") void this.loadRecords();
  }

  /**
   * A switch's read failed. The page settles on a goal whose tree is in hand, never on one
   * whose cells would stay loading for good (fuq, L1).
   *
   * Another read may have brought the new goal's tree in the meantime — a Refresh during the
   * switch, or an earlier switch to the same goal (A → B → A → B) that landed — and then the
   * page is simply on that goal, with its own figures and no bar. Otherwise it goes back to
   * the goal it showed before when that one's tree is still the one in hand (or it is the
   * whole target, which needs none); failing that, to the goal whose tree is in hand. The
   * bar names the switch that failed and the goal it went back to.
   */
  #switchFailed(goal: string, before: string, failed: SurfaceFailure): void {
    const inHand = this.goalTree?.goalId;
    if (inHand === goal) {
      this.#settledGoal = goal;
      return;
    }
    this.goal =
      before === WHOLE_TARGET || inHand === before
        ? before
        : (inHand ?? WHOLE_TARGET);
    this.#settledGoal = this.goal;
    this.switchFailure = {
      goalTitle: this.goals.find((each) => each.goalId === goal)?.title ?? goal,
      failure: failed,
    };
  }

  /**
   * The whole target reads no records, so an open path its tree does not hold — a merge
   * renamed it, or a link is from before one — is asked for by itself. One the server does
   * not know either stays as it is: nothing is open.
   */
  async #followRenamed(path: string): Promise<void> {
    if (this.graph.byPath.has(path)) return;
    const targetId = this.targetId;
    const call = await this.#host.client.surfaceNode(
      this.#host.serverUrl,
      targetId,
      path,
    );
    if (
      call._tag !== "Ok" ||
      this.targetId !== targetId ||
      this.selected !== path ||
      !this.graph.byPath.has(call.value.path)
    )
      return;
    this.selected = call.value.path;
    this.#openTo(call.value.path);
  }

  /** Reads the open node's records for the chosen goal. */
  async loadRecords(): Promise<void> {
    const path = this.selected;
    const goal = this.goal;
    const targetId = this.targetId;
    if (path === "" || goal === "" || goal === WHOLE_TARGET) {
      this.records = undefined;
      this.recordsState = "idle";
      if (path !== "" && goal === WHOLE_TARGET) await this.#followRenamed(path);
      return;
    }
    if (this.records?.path !== path || this.records.goalId !== goal)
      this.recordsState = "loading";
    const call = await this.#host.client.goalSurfaceNode(
      this.#host.serverUrl,
      targetId,
      goal,
      path,
    );
    if (
      this.selected !== path ||
      this.goal !== goal ||
      this.targetId !== targetId
    )
      return;
    if (call._tag === "Ok") {
      // A link from before a merge: the server knows what holds that path now.
      if (
        !this.graph.byPath.has(path) &&
        this.graph.byPath.has(call.value.path)
      ) {
        this.selected = call.value.path;
        this.#openTo(call.value.path);
      }
      this.records = call.value;
      this.recordsState = "ready";
      this.recordsDetail = "";
      return;
    }
    this.recordsDetail =
      this.#failureOf(call, "")?.detail ?? "These records could not be read.";
    this.recordsState = "failed";
  }

  /**
   * Refresh: the tree's counts and the open node's records, read again. A failure keeps
   * what is on screen and says so above it.
   */
  async refresh(): Promise<void> {
    const targetId = this.targetId;
    if (targetId === "" || this.refreshing) return;
    if (this.tree === undefined) {
      await this.load();
      return;
    }
    const visit = this.#visit;
    this.refreshing = true;
    try {
      const client = this.#host.client;
      const url = this.#host.serverUrl;
      const [tree, goals, scope, constraints, assets] = await Promise.all([
        client.surface(url, targetId),
        client.goals(url, targetId),
        client.scope(url, targetId),
        client.constraints(url, targetId),
        client.assets(url, targetId),
      ]);
      if (visit !== this.#visit) return;
      const failed = this.#failureOf(tree, `GET /targets/${targetId}/surface`);
      if (failed !== undefined || tree._tag !== "Ok") {
        this.refreshFailure = failed;
        return;
      }
      const assetsFailed = this.#failureOf(
        assets,
        `GET /targets/${targetId}/assets`,
      );
      // The tree is taken only together with the assets, as in assetsMoved: with figures
      // on screen they stay, both, and the bar says so. With none yet, the tree still reads.
      // Before the goal's tree is read: its counts belong to the new tree (review 1, L2).
      if (assetsFailed !== undefined && this.assets !== undefined) {
        this.refreshFailure = assetsFailed;
        return;
      }
      const goalFailed =
        this.goal === WHOLE_TARGET
          ? undefined
          : await this.#readGoalTree(this.goal);
      if (visit !== this.#visit) return;
      if (goalFailed !== undefined) {
        this.refreshFailure = goalFailed;
        return;
      }
      this.tree = tree.value;
      if (goals._tag === "Ok") this.goals = goals.value.goals;
      if (scope._tag === "Ok") this.scope = scope.value;
      if (assets._tag === "Ok") this.assets = assets.value.assets;
      this.assetsFailure = assetsFailed;
      // A quiet re-read that started before this one must not land over it.
      this.#movedTicket += 1;
      if (constraints._tag === "Ok") this.constraints = constraints.value;
      this.refreshFailure = undefined;
      this.switchFailure = undefined;
      this.#untuck(this.selected);
      await Promise.all([
        this.selected === "" ? Promise.resolve() : this.loadRecords(),
        this.#readReached(),
      ]);
    } finally {
      if (visit === this.#visit) {
        this.refreshing = false;
        this.#readMoved();
      }
    }
  }

  /** The one read after a first read or a Refresh, when something moved during it. */
  #readMoved(): void {
    if (this.#reachedMovedMeanwhile) {
      this.#reachedMovedMeanwhile = false;
      void this.reachedMoved();
    }
    if (this.#treeMovedMeanwhile) {
      this.#treeMovedMeanwhile = false;
      this.#movedMeanwhile = false;
      void this.refresh();
      return;
    }
    if (!this.#movedMeanwhile) return;
    this.#movedMeanwhile = false;
    void this.assetsMoved();
  }

  /**
   * The target's assets or its scope moved (round estate, UAT item 1): the tree, the
   * assets and the scope are read again, quietly — no spinner, nothing on screen cleared.
   * A read that fails leaves what was there, and the bar says so until one succeeds. The tree is taken only
   * together with the assets, so a row never shows a count its chips disagree with.
   *
   * Called by the app while this page is open: behind its own debounce, when the live feed
   * has caught up, and after the operator's own Exclude or Include. Never on a timer. While
   * a first read or a Refresh is under way it waits for that read and follows it, once: the
   * read on its way may have been answered before the change.
   */
  async assetsMoved(): Promise<void> {
    const targetId = this.targetId;
    if (this.readState === "loading" || this.refreshing) {
      this.#movedMeanwhile = true;
      return;
    }
    if (targetId === "" || this.readState !== "ready") return;
    const ticket = (this.#movedTicket += 1);
    const client = this.#host.client;
    const url = this.#host.serverUrl;
    const [tree, assets, scope] = await Promise.all([
      client.surface(url, targetId),
      client.assets(url, targetId),
      client.scope(url, targetId),
    ]);
    if (this.targetId !== targetId || ticket !== this.#movedTicket) return;
    if (tree._tag === "Refused" && tree.error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
      return;
    }
    if (tree._tag !== "Ok" || assets._tag !== "Ok") {
      // The rail has its own read and may be ahead now, so the bar says these are the last
      // figures (review 1, L1). With no assets yet, their own bar already says so.
      if (this.assets !== undefined)
        this.refreshFailure =
          this.#failureOf(tree, `GET /targets/${targetId}/surface`) ??
          this.#failureOf(assets, `GET /targets/${targetId}/assets`);
      return;
    }
    const wasEmpty = (this.tree?.nodes.length ?? 0) === 0;
    this.tree = tree.value;
    this.assets = assets.value.assets;
    this.assetsFailure = undefined;
    // The tree and the assets are new again: an older failure no longer holds (L3).
    this.refreshFailure = undefined;
    if (scope._tag === "Ok") this.scope = scope.value;
    // The first nodes of a target that had none: arranged as an arrival would arrange
    // them. Any other time the operator's own open and closed branches stand.
    if (wasEmpty)
      this.expanded = initialExpanded(this.graph, this.reachedGraph);
  }

  /**
   * The tree itself moved: the operator or a round's butler merged path segments, or one was
   * taken out. Paths changed all over it, so all of it is read again, as Refresh does; during
   * a read that may have been answered before the change, once more after it.
   */
  async treeMoved(): Promise<void> {
    if (this.readState === "loading" || this.refreshing) {
      this.#treeMovedMeanwhile = true;
      return;
    }
    if (this.targetId === "" || this.readState !== "ready") return;
    await this.refresh();
  }

  /**
   * Takes one raw segment out of a template: it becomes a node of its own, and the tree is
   * read again. True when it was; a refusal is in {@link splitRefusal}.
   */
  async takeOut(template: string, segment: string): Promise<boolean> {
    const targetId = this.targetId;
    if (targetId === "" || this.splitting) return false;
    const visit = this.#visit;
    this.splitting = true;
    this.splitRefusal = "";
    const call = await this.#host.client.splitSurfaceTemplate(
      this.#host.serverUrl,
      targetId,
      { path: template, segments: [segment] },
    );
    if (visit !== this.#visit) return false;
    this.splitting = false;
    if (call._tag !== "Ok") {
      this.splitRefusal =
        this.#failureOf(call, `POST /targets/${targetId}/surface/split`)
          ?.detail ?? "";
      return false;
    }
    await this.treeMoved();
    // The template's last segment took the open node with it: follow it.
    const moved = this.selected.replace(template, call.value.paths[0] ?? "");
    if (
      visit === this.#visit &&
      this.selected !== "" &&
      !this.graph.byPath.has(this.selected) &&
      this.graph.byPath.has(moved)
    )
      this.select(moved);
    return true;
  }

  /** Opens the "+N more" a node is behind, so its row is not lost while it is the open one. */
  #untuck(path: string): void {
    const node = this.graph.byPath.get(path);
    if (node === undefined || !node.tucked || node.parentId === null) return;
    this.setExpanded(moreIdOf(node.parentId), true);
  }

  /** Opens every drawn ancestor of a node, so its row is on screen. */
  #openTo(path: string): void {
    const node = this.graph.byPath.get(path);
    if (node === undefined) return;
    const next = new Set(this.expanded);
    for (const each of [...ancestorsOf(this.graph, node.nodeId), node]) {
      if (each !== node) next.add(each.nodeId);
      if (each.tucked && each.parentId !== null)
        next.add(moreIdOf(each.parentId));
    }
    this.expanded = next;
  }

  /**
   * Opens the host, and every heading on the way to one of what was reached through it. One
   * that is not held yet, recorded since the last read, is opened once it is.
   */
  #openToReached(id: string): void {
    const thing = this.reachedGraph.byId.get(id);
    this.#awaited = thing === undefined ? id : "";
    if (thing === undefined) return;
    const next = new Set(this.expanded);
    next.add(thing.hostId);
    next.delete(headingIdOf(thing.hostId));
    for (
      let front = thing.frontId;
      front !== null;
      front = this.reachedGraph.byId.get(front)?.frontId ?? null
    )
      next.add(headingIdOf(front));
    this.expanded = next;
  }

  #openAwaited(): void {
    if (this.#awaited !== "" && this.#awaited === this.selectedReached)
      this.#openToReached(this.#awaited);
  }

  /** Opens one of what was reached in its own sheet, in place of whatever is open. */
  selectReached(id: string): void {
    if (id === this.selectedReached) return;
    this.closeSheet();
    this.selectedReached = id;
    this.#openToReached(id);
  }

  /** Opens a node in the sheet (or swaps the sheet's node). */
  select(path: string): void {
    if (path === this.selected) return;
    this.selected = path;
    this.selectedReached = "";
    this.splitRefusal = "";
    this.records = undefined;
    this.#openTo(path);
    void this.loadRecords();
  }

  closeSheet(): void {
    this.selected = "";
    this.selectedReached = "";
    this.records = undefined;
    this.recordsState = "idle";
  }

  /** Opens or closes a row that has something under it. */
  setOpen(row: Row, open: boolean): void {
    // A host's heading starts open, so the open ids name it while it is closed.
    const named = row.kind === "heading" && row.behind === "host";
    this.setExpanded(row.id, named ? !open : open);
  }

  setExpanded(nodeId: string, open: boolean): void {
    if (this.expanded.has(nodeId) === open) return;
    const next = new Set(this.expanded);
    if (open) next.add(nodeId);
    else next.delete(nodeId);
    this.expanded = next;
  }
}
