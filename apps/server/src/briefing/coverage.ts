/**
 * The goal briefing's shape by attack surface (goal port G2, the operator's decisions of
 * 2026-11-21): which observation supersedes which, whose full record a round is given,
 * and the host → endpoint coverage index of one-liners. Pure functions over the goal's
 * observations and their asset links; `goalBriefing.ts` reads the store and renders.
 *
 * ## Superseded
 *
 * A later observation supersedes an earlier one when, and only when:
 *
 * - **the same claim** — their tested claims are equal after {@link normalisedClaim}: case
 *   folded, whitespace collapsed, trailing punctuation dropped. Nothing fuzzier: two claims
 *   that are worded differently are two claims, because deciding they mean the same thing is
 *   a judgement this code must not make on a planner's behalf. The intent is **not** part of
 *   it: a later intent that re-tests the same claim on the same endpoint is exactly the
 *   repetition this exists to fold, and the claim text is already the narrow part.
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
 * ## Records
 *
 * A body is printed in full when any of {@link BriefingRecordReason} holds; otherwise the
 * observation is condensed to its line, and `read_observation` returns it. "Latest per
 * (asset, claim)" is read as "not superseded", so a conclusive result that a later
 * inconclusive one could not supersede keeps its body.
 */
import type {
  BriefedObservation,
  BriefingRecordReason,
  CoverageEndpoint,
  CoverageHost,
  CoverageLine,
  GoalBriefingIntent,
  Observation,
  ObservationAssetLink,
  ObservationAssetRelation,
  OpenQuestion,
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

/** A tested claim on one line: whitespace collapsed, cut at a word past {@link CLAIM_LINE_MAX}. */
export const oneLineClaim = (claim: string): string => {
  const line = claim.replace(/\s+/gu, " ").trim();
  if (line.length <= CLAIM_LINE_MAX) return line;
  const cut = line.slice(0, CLAIM_LINE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > CLAIM_LINE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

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
 * Observations are compared within one claim group, so the cost is quadratic only in how
 * often one claim was repeated.
 */
export const supersededBy = (
  observations: readonly Observation[],
): ReadonlyMap<string, string> => {
  const byClaim = new Map<string, Observation[]>();
  for (const observation of observations) {
    if ((observation.assets ?? []).length === 0) continue;
    const key = normalisedClaim(observation.testedClaim);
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

/**
 * Every observation of the goal as the briefing names it, with why its body is printed —
 * or none, when it is condensed.
 */
export const briefedObservations = (input: {
  readonly observations: readonly Observation[];
  readonly intents: readonly GoalBriefingIntent[];
  readonly openQuestions: readonly OpenQuestion[];
  /** Observations recorded since the goal's previous round ended. */
  readonly sinceLastRound: ReadonlySet<string>;
}): readonly BriefedObservation[] => {
  const superseded = supersededBy(input.observations);
  const openWork = new Set<string>();
  for (const intent of input.intents)
    if (LIVE_INTENT.has(intent.status))
      for (const anchor of intent.anchoredTo) openWork.add(anchor);
  /*
   * An open question pins its raiser's and addressers' bodies only while they are not
   * superseded (operator, 2026-11-21). Real workers record an untested dimension on nearly
   * every observation, so pinning every raiser condensed nothing; the question itself stays
   * listed in full, and a superseded raiser is one `read_observation` away.
   */
  for (const question of input.openQuestions) {
    if (question.status === "addressedWithEvidence") continue;
    if (!superseded.has(question.raisedBy.observationId))
      openWork.add(question.raisedBy.observationId);
    for (const addresser of question.addressedBy)
      if (!superseded.has(addresser.observationId))
        openWork.add(addresser.observationId);
  }
  return [...input.observations]
    .sort((a, b) => a.sequence - b.sequence)
    .map((observation) => {
      const id = observation.observationId;
      const linked = (observation.assets ?? []).length > 0;
      const by = superseded.get(id) ?? null;
      const because: BriefingRecordReason[] = [];
      if (input.sinceLastRound.has(id)) because.push("since_last_round");
      if (linked && by === null) because.push("latest");
      if (openWork.has(id)) because.push("open_work");
      if (!linked) because.push("unlinked");
      return {
        observationId: id,
        sequence: observation.sequence,
        intentId: observation.provenance.intentId,
        outcome: observation.outcome,
        claim: oneLineClaim(observation.testedClaim),
        supersededBy: by,
        recordBecause: because,
        flow: flowOf(observation),
      };
    });
};

/* ── The coverage index ───────────────────────────────────────────────────── */

interface LineDraft {
  readonly observationId: string;
  readonly sequence: number;
  readonly relations: Set<ObservationAssetRelation>;
  readonly members: Set<string>;
}

const addLine = (
  lines: Map<string, LineDraft>,
  observation: Observation,
  relation: ObservationAssetRelation,
  member: string | undefined,
): void => {
  const line = lines.get(observation.observationId) ?? {
    observationId: observation.observationId,
    sequence: observation.sequence,
    relations: new Set<ObservationAssetRelation>(),
    members: new Set<string>(),
  };
  line.relations.add(relation);
  if (member !== undefined) line.members.add(member);
  lines.set(observation.observationId, line);
};

const RELATION_ORDER: readonly ObservationAssetRelation[] = ["tested", "used"];

const finishLines = (
  lines: Map<string, LineDraft>,
  grouped: boolean,
): readonly CoverageLine[] =>
  [...lines.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .map((line) => ({
      observationId: line.observationId,
      relations: RELATION_ORDER.filter((relation) =>
        line.relations.has(relation),
      ),
      members: grouped ? [...line.members].sort() : [],
    }));

/**
 * The host → endpoint tree of the assets the goal's observations linked, each with the
 * lines of the observations that linked it. An observation's line repeats under every asset
 * it links. Endpoints whose paths differ only in id-like segments share one `{id}` line,
 * listing the member assets (display only). Hosts and endpoints sort by name, lines by
 * sequence.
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
      if (link.kind === "host") {
        const host = hostDraft(link.identity);
        host.hostAssetId = link.assetId;
        addLine(host.lines, observation, link.relation, undefined);
        continue;
      }
      const parts = endpointParts(link.identity);
      if (parts === undefined) {
        // An identity that does not read as an endpoint is its own line under itself.
        const host = hostDraft(link.identity);
        addLine(host.lines, observation, link.relation, undefined);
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
      addLine(endpoint.lines, observation, link.relation, parts.path);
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
