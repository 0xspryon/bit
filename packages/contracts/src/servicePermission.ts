/**
 * What agents may do with a service or files they reach only through an in-scope host
 * (execution contexts, step 4; design `2026-12-25-execution-contexts-design.md`,
 * "Permission").
 *
 * The operator sets one of three options, for the whole target and, where one service needs
 * another, for that service. This module owns the words and **the one place that works out
 * what holds and why** ({@link servicePermissionOf}): the store's answers, every prompt and
 * both pages read it from here.
 *
 * It is an instruction to agents. bit blocks no request because of it.
 *
 * Browser-safe: Effect Schema and string operations only.
 */
import { Schema } from "effect";

import {
  isLoopbackHost,
  normaliseHost,
  scopeStateOf,
  type HostScopeLabel,
  type ScopeEntry,
} from "./scope";

/** The options, most allowed first. */
export const SERVICE_OPTIONS = [
  "read_only",
  "report_only",
  "excluded",
] as const;
export const ServiceOption = Schema.Literals(SERVICE_OPTIONS);
export type ServiceOption = typeof ServiceOption.Type;

/** Where every target starts, and what holds until the operator sets another. */
export const DEFAULT_SERVICE_OPTION: ServiceOption = "report_only";

/** An option as the pages write it. */
export const SERVICE_OPTION_LABELS: Readonly<Record<ServiceOption, string>> = {
  read_only: "Read only",
  report_only: "Report only",
  excluded: "Excluded",
};

/** What an option lets agents do, as the pages say it. */
export const SERVICE_OPTION_SENTENCES: Readonly<Record<ServiceOption, string>> =
  {
    read_only: "Read through the way in, as far as a test needs.",
    report_only: "Prove that the bug reaches it and how, and report that.",
    excluded: "Send nothing towards it, not even to prove it.",
  };

/**
 * What holds for one service: an option, or `in_scope` where the operator's scope covers its
 * address and no option of its own says less. Then the options' limits are lifted, and the
 * way in stays the only route.
 */
export const HeldPermission = Schema.Literals(["in_scope", ...SERVICE_OPTIONS]);
export type HeldPermission = typeof HeldPermission.Type;

/**
 * Why it holds.
 *
 * - `scope_out` — the operator's scope excludes its address; nothing set here changes that.
 * - `front` — the service it is reached through is allowed less, and it can't be allowed more.
 * - `own` — its own option.
 * - `scope_in` — the operator's scope covers its address.
 * - `target` — the target's option, which it follows.
 */
export const PermissionReason = Schema.Literals([
  "scope_out",
  "front",
  "own",
  "scope_in",
  "target",
]);
export type PermissionReason = typeof PermissionReason.Type;

export interface ServicePermission {
  readonly holds: HeldPermission;
  readonly because: PermissionReason;
}

const RANK: Readonly<Record<HeldPermission, number>> = {
  excluded: 0,
  report_only: 1,
  read_only: 2,
  in_scope: 3,
};

/** Whether an option allows more than what holds for the service in front. */
export const isBeyond = (
  option: ServiceOption,
  front: HeldPermission | null,
): boolean => front !== null && RANK[option] > RANK[front];

/** The operator's scope, as far as a service's address is matched against it. */
export interface ServiceScope {
  readonly entries: readonly ScopeEntry[];
  readonly hostLabels: readonly HostScopeLabel[];
}

/**
 * What the operator's scope says of a service's address: a decision, or undefined where
 * nothing covers it. A loopback address is never matched: it is the target's own machine, and
 * the entry an operator wrote for `127.0.0.1` means another one. Nor is a service without a
 * known address, or a host's files, which have none.
 */
export const serviceScopeOf = (
  address: string | null,
  scope: ServiceScope,
): "in" | "out" | undefined => {
  if (address === null) return undefined;
  const host = normaliseHost(address);
  if (host === "" || isLoopbackHost(host)) return undefined;
  const state = scopeStateOf({
    entries: scope.entries,
    hostLabel: scope.hostLabels.find((label) => label.host === host),
    subject: { host },
  });
  return state.by._tag === "default" ? undefined : state.state;
};

/**
 * What agents may do with one service, and why: the **only** place this is worked out. Never
 * stored, so a change to the scope, the target's option or the service in front changes what
 * every reader says at once.
 *
 * In this order: excluded by the operator's scope, whatever else is set; its own option; in
 * scope by the operator's scope; the target's option. Then never more than what holds for
 * the service in front. An option of its own that this beats stays set, and holds again when
 * the limit goes.
 */
export const servicePermissionOf = (service: {
  /** Its own option, or null while it follows the target. */
  readonly own: ServiceOption | null;
  readonly scope: "in" | "out" | undefined;
  /** What holds for the service it is reached through; null behind a host. */
  readonly front: HeldPermission | null;
  readonly target: ServiceOption;
}): ServicePermission => {
  if (service.scope === "out")
    return { holds: "excluded", because: "scope_out" };
  const alone: ServicePermission =
    service.own !== null
      ? { holds: service.own, because: "own" }
      : service.scope === "in"
        ? { holds: "in_scope", because: "scope_in" }
        : { holds: service.target, because: "target" };
  return service.front !== null && RANK[service.front] < RANK[alone.holds]
    ? { holds: service.front, because: "front" }
    : alone;
};

/** One service as {@link servicePermissionsOf} walks a target's. */
export interface PermittedService {
  readonly id: string;
  /** `host:port`, or null when it is not known or it is a host's files. */
  readonly address: string | null;
  /** The service it is reached through, or null behind a host. */
  readonly frontId: string | null;
  readonly own: ServiceOption | null;
}

/** What holds for each of a target's services, each after the one in front of it. */
export const servicePermissionsOf = (
  services: readonly PermittedService[],
  target: ServiceOption,
  scope: ServiceScope,
): ReadonlyMap<string, ServicePermission> => {
  const byId = new Map(services.map((each) => [each.id, each]));
  const known = new Map<string, ServicePermission>();
  const holdsFor = (
    service: PermittedService,
    walking: ReadonlySet<string>,
  ): ServicePermission => {
    const before = known.get(service.id);
    if (before !== undefined) return before;
    const front =
      service.frontId === null || walking.has(service.frontId)
        ? undefined
        : byId.get(service.frontId);
    const permission = servicePermissionOf({
      own: service.own,
      scope: serviceScopeOf(service.address, scope),
      front:
        front === undefined
          ? null
          : holdsFor(front, new Set([...walking, service.id])).holds,
      target,
    });
    known.set(service.id, permission);
    return permission;
  };
  for (const service of services) holdsFor(service, new Set());
  return known;
};
