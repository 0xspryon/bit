/**
 * The goal briefing's shape by attack surface (goal port G2, the operator's decisions of
 * 2026-11-21; thin briefing 2, 2026-11-26): which observation supersedes which, each
 * observation's one line, and coverage by asset — ids and outcomes of what tested each
 * asset. Pure functions over the goal's observations and their asset links;
 * `goalBriefing.ts` reads the store and renders. No body is selected for printing: every
 * observation is named once, and `read_observation` returns its full record (decision D1).
 *
 * ## Superseded
 *
 * A later observation supersedes an earlier one when, and only when:
 *
 * - **the same claim** — their tested claims are equal after {@link normalisedClaim}:
 *   Unicode NFKC, case folded, whitespace collapsed, trailing punctuation dropped. Nothing fuzzier: two claims
 *   that are worded differently are two claims, because deciding they mean the same thing is
 *   a judgement this code must not make on a planner's behalf. The intent is **not** part of
 *   it: a later intent that re-tests the same claim on the same endpoint is exactly the
 *   repetition this exists to fold, and the claim text is already the narrow part.
 * - **under the same actors** — their {@link actorRoles} are the same set (G2 fix 1, the
 *   operator, 2026-11-21): a positive IDOR as bob is not superseded by a later negative as
 *   an anonymous caller, whose claim text and endpoint are the same. An observation whose
 *   actors are unknown — no actor, or one without a label — neither supersedes nor is
 *   superseded: when unsure, do not supersede.
 * - **on the same assets** — the later one is about every asset the earlier one is about
 *   ({@link aboutAssets}: its `tested` links, or every link when it tested none), by raw
 *   asset id. Path-id grouping is display only: `/orders/1` (someone else's order) and
 *   `/orders/2` (the control) are different assets and never supersede each other.
 * - **not a conclusive result by an inconclusive one** — a positive or negative earlier
 *   observation is never superseded by a later inconclusive one; an inconclusive one is
 *   superseded by anything later that qualifies.
 *
 * An observation with no asset link is never superseded: there is nothing to compare it
 * on. When several later observations qualify, the newest is named — it is never itself
 * superseded by one that would not also supersede the earlier (the asset rule is a superset
 * relation and the claim rule an equality, so qualifying is transitive except across the
 * conclusive exception, which keeps the conclusive one standing).
 *
 * ## What is new
 *
 * An observation is new when it was recorded after the goal's previous round's planner was
 * briefed (G2 fix 2's boundary): while that round ran, or since it ended. Every observation
 * is new to a goal's first round.
 */
import type {
  BriefedObservation,
  CoverageEndpoint,
  CoverageHost,
  CoverageLine,
  GoalBriefingIntent,
  Observation,
  ObservationAssetLink,
} from "@bit/contracts";

/** A claim as superseding compares it: case folded, whitespace collapsed, no trailing stop. */
export const normalisedClaim = (claim: string): string =>
  claim
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[\s.!?;:,]+$/u, "");

/** The longest one-line claim the index prints before it cuts with an ellipsis. */
export const CLAIM_LINE_MAX = 200;

/**
 * A tested claim on one line: whitespace collapsed, cut at a word past `max` code points
 * ({@link CLAIM_LINE_MAX} unless the caller says). Counted in code points, as `result_line`
 * is, so a cut never splits a surrogate pair (thin briefing D review nit).
 */
export const oneLineClaim = (
  claim: string,
  max: number = CLAIM_LINE_MAX,
): string => {
  const line = claim.replace(/\s+/gu, " ").trim();
  const points = Array.from(line);
  if (points.length <= max) return line;
  const cut = points.slice(0, max).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > cut.length / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/** One label as superseding compares it: NFKC, case folded, whitespace collapsed. */
const normalisedLabel = (label: string): string =>
  label.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

/**
 * One actor as superseding compares it: its normalised account, `null` when it acted
 * unauthenticated, and its normalised role, `null` when none is recorded or it is the
 * account. Compared as a pair, never as its label: `alice/shopper` with no role and `alice`
 * as `shopper` print alike and are two actors, and so are an anonymous caller and an
 * account literally named `anonymous` (G2 review 2 nit).
 */
interface ActorRole {
  readonly account: string | null;
  readonly role: string | null;
}

/** The actor roles, normalised and deduplicated, or `undefined` when they are unknown. */
const actorRoleSet = (
  observation: Observation,
): readonly ActorRole[] | undefined => {
  const roles = new Map<string, ActorRole>();
  const add = (role: ActorRole) =>
    roles.set(JSON.stringify([role.account, role.role]), role);
  if (observation._tag === "summary") {
    const account = normalisedLabel(observation.conditions.account);
    if (account === "") return undefined;
    add({ account, role: null });
  } else {
    for (const testCase of observation.cases)
      for (const actor of testCase.actors) {
        const account =
          actor.account === null ? null : normalisedLabel(actor.account);
        const role = actor.role === null ? null : normalisedLabel(actor.role);
        if (account === "" || role === "") return undefined;
        // A role that only repeats the name adds nothing (`bob` as `bob`, an
        // unauthenticated caller as `anonymous`).
        add({
          account,
          role: role === (account ?? "anonymous") ? null : role,
        });
      }
  }
  return roles.size === 0
    ? undefined
    : [...roles.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, role]) => role);
};

/**
 * The actor roles an observation was recorded under, as its line shows them: one label per
 * actor — its account, or `anonymous` when it acted unauthenticated, with `/role` when a role
 * is recorded and differs from the account — normalised, deduplicated and sorted, over every
 * case. A summary-format observation has one label: its `conditions.account`, the only actor
 * field it carries. Superseding compares the actors themselves ({@link actorKey}), not these
 * labels, which can coincide for two different actors.
 *
 * `undefined` when they are unknown: no actor at all, or one whose account or role reads as
 * nothing once normalised. Such an observation never supersedes and is never superseded.
 */
export const actorRoles = (
  observation: Observation,
): readonly string[] | undefined => {
  const roles = actorRoleSet(observation);
  if (roles === undefined) return undefined;
  const labels = new Set(
    roles.map(({ account, role }) => {
      const name = account ?? "anonymous";
      return role === null ? name : `${name}/${role}`;
    }),
  );
  return [...labels].sort();
};

/**
 * The actors as superseding compares them: the normalised (account, role) pairs, in one
 * unambiguous encoding. `undefined` when they are unknown.
 */
export const actorKey = (observation: Observation): string | undefined => {
  const roles = actorRoleSet(observation);
  return roles === undefined
    ? undefined
    : JSON.stringify(roles.map(({ account, role }) => [account, role]));
};

/** Actor roles on a one-liner: `as bob`, `anonymous`, `as admin+bob`, `actors unknown`. */
export const actorsText = (actors: readonly string[]): string =>
  actors.length === 0
    ? "actors unknown"
    : actors.length === 1 && actors[0] === "anonymous"
      ? "anonymous"
      : `as ${actors.map((label) => oneLineLabel(label)).join("+")}`;

/** The longest actor label a line prints (a summary's account is prose). */
const LABEL_LINE_MAX = 60;
const oneLineLabel = (label: string): string =>
  label.length <= LABEL_LINE_MAX
    ? label
    : `${label.slice(0, LABEL_LINE_MAX).trimEnd()}…`;

const isConclusive = (outcome: Observation["outcome"]): boolean =>
  outcome === "positive" || outcome === "negative";

/**
 * The assets an observation is about, for superseding: the ones it tested, or — when it
 * tested none and only used some — every one it links. Empty for one without links.
 */
export const aboutAssets = (observation: Observation): ReadonlySet<string> => {
  const links = observation.assets ?? [];
  const tested = links.filter((link) => link.relation === "tested");
  return new Set((tested.length > 0 ? tested : links).map((l) => l.assetId));
};

const covers = (
  later: ReadonlySet<string>,
  earlier: ReadonlySet<string>,
): boolean => [...earlier].every((assetId) => later.has(assetId));

/**
 * Which observation supersedes which: earlier id → the newest later id that supersedes it.
 * Observations are compared within one (claim, actor roles) group, so the cost is quadratic
 * only in how often one claim was repeated under the same actors.
 */
export const supersededBy = (
  observations: readonly Observation[],
): ReadonlyMap<string, string> => {
  const byClaim = new Map<string, Observation[]>();
  for (const observation of observations) {
    if ((observation.assets ?? []).length === 0) continue;
    const actors = actorKey(observation);
    if (actors === undefined) continue;
    // A JSON pair: neither part's text can run into the other's.
    const key = JSON.stringify([
      normalisedClaim(observation.testedClaim),
      actors,
    ]);
    const group = byClaim.get(key) ?? [];
    group.push(observation);
    byClaim.set(key, group);
  }
  const result = new Map<string, string>();
  for (const group of byClaim.values()) {
    const ascending = [...group].sort((a, b) => a.sequence - b.sequence);
    ascending.forEach((earlier, index) => {
      const about = aboutAssets(earlier);
      for (let later = ascending.length - 1; later > index; later -= 1) {
        const candidate = ascending[later];
        if (candidate === undefined) continue;
        if (
          isConclusive(earlier.outcome) &&
          candidate.outcome === "inconclusive"
        )
          continue;
        if (!covers(aboutAssets(candidate), about)) continue;
        result.set(earlier.observationId, candidate.observationId);
        break;
      }
    });
  }
  return result;
};

/* ── Identities, paths and the id grouping ─────────────────────────────────── */

/** An endpoint identity's parts: `METHOD scheme//host:port/path`. */
interface EndpointParts {
  readonly method: string;
  readonly host: string;
  readonly path: string;
}

const ENDPOINT_IDENTITY =
  /^(\S+) [a-z][a-z0-9+.-]*:\/\/((?:\[[^\]]+\]|[^/\s]+):\d+)(\/.*)?$/u;

/** The parts of an endpoint identity, or undefined for one that does not read as one. */
export const endpointParts = (identity: string): EndpointParts | undefined => {
  const match = ENDPOINT_IDENTITY.exec(identity);
  if (match === null) return undefined;
  return {
    method: match[1] ?? "",
    host: match[2] ?? "",
    path: match[3] ?? "/",
  };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LONG_HEX = /^[0-9a-f]{16,}$/iu;
const NUMBER = /^\d+$/u;

/** A path segment that reads as an id: a number, a UUID, or a long hex string. */
export const isIdSegment = (segment: string): boolean =>
  NUMBER.test(segment) || UUID.test(segment) || LONG_HEX.test(segment);

/** A path with its id-like segments as `{id}`: display grouping only, never identity. */
export const pathTemplate = (path: string): string =>
  path
    .split("/")
    .map((segment) => (isIdSegment(segment) ? "{id}" : segment))
    .join("/");

/**
 * One linked asset as the index and a flow show it: `METHOD /path` with ids templated, or
 * the host. `withHost` prefixes an endpoint's host, for a flow that crosses hosts.
 */
const stepOf = (link: ObservationAssetLink, withHost: boolean): string => {
  if (link.kind === "host") return link.identity;
  const parts = endpointParts(link.identity);
  if (parts === undefined) return link.identity;
  return `${parts.method} ${withHost ? parts.host : ""}${pathTemplate(parts.path)}`;
};

const hostOf = (link: ObservationAssetLink): string =>
  link.kind === "host"
    ? link.identity
    : (endpointParts(link.identity)?.host ?? link.identity);

/**
 * An observation's assets in the order the worker sent them, one step per distinct asset,
 * as the index shows them. Its flow when there are two or more.
 */
export const flowOf = (observation: Observation): readonly string[] => {
  const links = observation.assets ?? [];
  const seen = new Set<string>();
  const distinct = links.filter((link) => {
    if (seen.has(link.assetId)) return false;
    seen.add(link.assetId);
    return true;
  });
  const hosts = new Set(distinct.map(hostOf));
  const steps = distinct.map((link) => stepOf(link, hosts.size > 1));
  // Two assets that show as one step (`/orders/1`, `/orders/2`) are one step of the flow.
  return steps.filter((step, index) => step !== steps[index - 1]);
};

/* ── The selection ─────────────────────────────────────────────────────────── */

const LIVE_INTENT: ReadonlySet<GoalBriefingIntent["status"]> = new Set([
  "proposed",
  "open",
  "claimed",
]);

/** Finished: completed with any outcome, closed by a planner, or rejected. */
const isSettled = (status: GoalBriefingIntent["status"]): boolean =>
  !LIVE_INTENT.has(status);

/**
 * Every observation of the goal as the briefing names it, ascending by sequence: one line
 * each (thin briefing 2).
 */
export const briefedObservations = (input: {
  readonly observations: readonly Observation[];
  readonly intents: readonly GoalBriefingIntent[];
  /**
   * Observations recorded since the goal's previous round's planner was briefed (G2 fix 2):
   * the "what changed" block's own read. They are {@link BriefedObservation.isNew}.
   */
  readonly sinceLastRound: ReadonlySet<string>;
  /**
   * Which finding intents build on each exploration intent (findings loop F5): what puts
   * `→ <finding intent>` on that intent's observations. Absent: none does.
   */
  readonly usedBy?: ReadonlyMap<string, readonly string[]> | undefined;
}): readonly BriefedObservation[] => {
  /*
   * Supersession is the exploration lines' alone (findings loop F5). An observation
   * recorded under a finding, fact-check or verification intent is knowledge about one
   * claim under one worker's setup: it never supersedes an exploration line, and is never
   * superseded — a second worker re-running a finding intent's markers must not hide the
   * first worker's line, or "2 workers" would read as one.
   */
  const exploration = new Set(
    input.intents
      .filter((intent) => (intent.kind ?? "exploration") === "exploration")
      .map((intent) => intent.intentId),
  );
  const superseded = supersededBy(
    input.observations.filter((observation) =>
      exploration.has(observation.provenance.intentId),
    ),
  );
  const settledIntents = new Set(
    input.intents
      .filter((intent) => isSettled(intent.status))
      .map((intent) => intent.intentId),
  );
  return [...input.observations]
    .sort((a, b) => a.sequence - b.sequence)
    .map((observation) => {
      const id = observation.observationId;
      return {
        observationId: id,
        sequence: observation.sequence,
        intentId: observation.provenance.intentId,
        outcome: observation.outcome,
        ...(observation.inconclusiveReason === undefined
          ? {}
          : { inconclusiveReason: observation.inconclusiveReason }),
        claim: oneLineClaim(observation.testedClaim),
        resultLine: observation.resultLine,
        isNew: input.sinceLastRound.has(id),
        actors: actorRoles(observation) ?? [],
        supersededBy: superseded.get(id) ?? null,
        intentSettled: settledIntents.has(observation.provenance.intentId),
        flow: flowOf(observation),
        // A positive that could not be checked yet (findings loop F4).
        ...(observation.triage?.status === "pending"
          ? { triagePending: observation.triage.cause }
          : {}),
        // Its attempt's result check disagreed with it (F5 review 1, L8 / M3).
        ...(observation.triage?.contested === undefined
          ? {}
          : { contested: true as const }),
        // The finding intents that took this lead up (findings loop F5).
        ...((input.usedBy?.get(observation.provenance.intentId) ?? [])
          .length === 0
          ? {}
          : {
              usedBy: input.usedBy?.get(observation.provenance.intentId) ?? [],
            }),
      };
    });
};

/* ── The coverage index ───────────────────────────────────────────────────── */

interface LineDraft {
  readonly observationId: string;
  readonly sequence: number;
  readonly members: Set<string>;
}

const addLine = (
  lines: Map<string, LineDraft>,
  observation: Observation,
  member: string | undefined,
): void => {
  const line = lines.get(observation.observationId) ?? {
    observationId: observation.observationId,
    sequence: observation.sequence,
    members: new Set<string>(),
  };
  if (member !== undefined) line.members.add(member);
  lines.set(observation.observationId, line);
};

const finishLines = (
  lines: Map<string, LineDraft>,
  grouped: boolean,
): readonly CoverageLine[] =>
  [...lines.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .map((line) => ({
      observationId: line.observationId,
      members: grouped ? [...line.members].sort() : [],
    }));

/**
 * Coverage by asset: the host → endpoint tree of the assets the goal's observations
 * **tested**, each with the observations that tested it (thin briefing 2, decision D2).
 * `used` links are not listed — an observation's own line names them in its flow — and an
 * asset nothing tested has no entry. Endpoints whose paths differ only in id-like segments
 * share one `{id}` entry, listing the member assets (display only). Hosts and endpoints
 * sort by name, lines by sequence.
 */
export const coverageIndex = (
  observations: readonly Observation[],
): readonly CoverageHost[] => {
  interface EndpointDraft {
    readonly method: string;
    readonly template: string;
    readonly members: Map<string, { identity: string; path: string }>;
    readonly lines: Map<string, LineDraft>;
  }
  interface HostDraft {
    hostAssetId: string | null;
    readonly lines: Map<string, LineDraft>;
    readonly endpoints: Map<string, EndpointDraft>;
  }
  const hosts = new Map<string, HostDraft>();
  const hostDraft = (host: string): HostDraft => {
    const found = hosts.get(host);
    if (found !== undefined) return found;
    const made: HostDraft = {
      hostAssetId: null,
      lines: new Map(),
      endpoints: new Map(),
    };
    hosts.set(host, made);
    return made;
  };
  for (const observation of observations) {
    for (const link of observation.assets ?? []) {
      if (link.relation !== "tested") continue;
      if (link.kind === "host") {
        const host = hostDraft(link.identity);
        host.hostAssetId = link.assetId;
        addLine(host.lines, observation, undefined);
        continue;
      }
      const parts = endpointParts(link.identity);
      if (parts === undefined) {
        // An identity that does not read as an endpoint is its own line under itself.
        const host = hostDraft(link.identity);
        addLine(host.lines, observation, undefined);
        continue;
      }
      const host = hostDraft(parts.host);
      const template = pathTemplate(parts.path);
      const key = `${template} ${parts.method}`;
      const endpoint = host.endpoints.get(key) ?? {
        method: parts.method,
        template,
        members: new Map(),
        lines: new Map(),
      };
      endpoint.members.set(link.assetId, {
        identity: link.identity,
        path: parts.path,
      });
      addLine(endpoint.lines, observation, parts.path);
      host.endpoints.set(key, endpoint);
    }
  }
  return [...hosts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, draft]): CoverageHost => ({
      host,
      hostAssetId: draft.hostAssetId,
      lines: finishLines(draft.lines, false),
      endpoints: [...draft.endpoints.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, endpoint]): CoverageEndpoint => {
          const members = [...endpoint.members.entries()]
            .map(([assetId, member]) => ({ assetId, ...member }))
            .sort((a, b) => a.path.localeCompare(b.path));
          const grouped = members.length > 1;
          return {
            label: `${endpoint.method} ${grouped ? endpoint.template : (members[0]?.path ?? endpoint.template)}`,
            members,
            lines: finishLines(endpoint.lines, grouped),
          };
        }),
    }));
};
