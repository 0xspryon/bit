/**
 * The scope block an agent is given, from one renderer.
 *
 * Two paths prompt an agent to act on a target and they differ in everything else: a
 * planner round goes through `plan/roundPrompt.ts`'s preamble, and a worker attempt gets
 * its intent's question and nothing else. **One renderer produces the block for both**, so
 * the two prompts cannot drift about what the scope is — which is the anti-goal about two
 * code paths that can disagree, applied to the half an agent actually reads.
 *
 * The framing follows ScopeWeaver's `agent/constraints.go`, including its closing sentence
 * that discovering something outside the scope does not grant authorization. What is *not*
 * borrowed is where the text comes from: ScopeWeaver builds its block from free-text
 * `task_constraints` rather than from its own scope table, so the thing the agent reads
 * and the thing the coverage query uses are two unrelated strings. Here both come from the
 * entries and the labels.
 *
 * ## Three rules on the block itself
 *
 * - **Nothing in scope means no block.** With no `in` entry and no `in` label, the target
 *   gets the prompt it gets today, unchanged. Rendering "In scope: (nothing)" would tell
 *   every existing target's agent it may touch nothing, and migration `0022` creates these
 *   tables empty for every target that already exists. The block appears the moment the
 *   operator puts the first thing in scope. Once they set what agents may do with a service
 *   they reach through a host ({@link ServicesForPrompt.anySet}), a block with that part
 *   alone appears without it.
 * - **The planner's variant drops the `record_asset` line**, because the planner cannot
 *   call it, and words the rule on what is reached only through an asset for whoever plans
 *   ({@link reachedThroughRules}). The rest is identical, from this same function.
 * - **It is never truncated.** `GOAL_BRIEFING_MAX_CHARS` bounds the briefing and this sits
 *   outside it. Truncating an in-scope list would be the silent-coverage anti-goal with
 *   extra steps, and truncating the out-list would tell an agent a host is fair game.
 *
 * ## Why labels are folded in rather than listed apart
 *
 * From the agent's side there is no difference between "excluded because you typed it" and
 * "excluded because you clicked it" — both are the operator saying so, and an agent given
 * two lists to reconcile would be doing the store's job. So each entry appears under its
 * own effect and each label under its state, and a label that overrode an entry appears
 * once, under the effect the label gave it, and not at all under the other.
 *
 * That last clause is a suppression rule rather than a consequence of deduplication, and
 * it is implemented as one — see {@link scopeListsOf}. Deduplication is by rendered
 * sentence, and the sentence a label renders differs from the sentence its entry renders
 * by the words `, set by hand`, so two sentences about one host never collide on their
 * own.
 */
import {
  DEFAULT_SERVICE_OPTION,
  describeScopeEntry,
  type AssetScopeLabel,
  type HeldPermission,
  type HostScopeLabel,
  type ScopeEntry,
  type ServiceOption,
  type ServicePermission,
} from "@bit/contracts";

import { neutraliseTag } from "./template";

/** The first line of the block, which is also how a test and a reader recognise one. */
export const SCOPE_BLOCK_MARKER =
  "[Authorized testing scope — highest priority]";

/**
 * Which agent the block is for.
 *
 * What differs is a capability rather than a tone: a worker can call `record_asset` and a
 * planner round cannot (D9), so telling a round to record what it finds would be an
 * instruction it has no tool for; and only a round could ask the operator or write an
 * operator's agreement into a task.
 */
export type ScopeAudience = "worker" | "planner";

/** One labelled asset, with the identity the block names it by. */
export interface LabelledAsset {
  readonly label: AssetScopeLabel;
  /** The asset's canonical identity, which is what an agent can act on. */
  readonly identity: string;
}

/** Everything the block is rendered from. The store's `targetScope`, essentially. */
export interface ScopeForPrompt {
  readonly entries: readonly ScopeEntry[];
  readonly hostLabels: readonly HostScopeLabel[];
  readonly assetLabels: readonly LabelledAsset[];
}

/**
 * How wide a rendered list line may be before it wraps.
 *
 * A prompt is read by a model and, in the Scope tab's preview panel, by the operator. A
 * single 2,000-character line is legible to neither, and the wrap point is fixed rather
 * than terminal-derived so the block is a pure function of the scope.
 */
const WRAP_AT = 76;

/**
 * One labelled list, wrapped, with its items separated by semicolons.
 *
 * Semicolons rather than commas because an item can contain a comma — "and every
 * subdomain" will not, but an operator's own value could — and a list an agent has to
 * guess the boundaries of is a list it can misread.
 */
const renderList = (label: string, items: readonly string[]): string[] => {
  const lines: string[] = [];
  let current = `${label}:`;
  for (const [index, item] of items.entries()) {
    const piece = index === items.length - 1 ? item : `${item};`;
    if (
      current.length + 1 + piece.length > WRAP_AT &&
      current !== `${label}:`
    ) {
      lines.push(current);
      // Two spaces, so a wrapped continuation is visibly part of the line above it
      // rather than a new heading.
      current = `  ${piece}`;
      continue;
    }
    current = `${current} ${piece}`;
  }
  lines.push(current);
  return lines;
};

/**
 * The in-scope and out-of-scope lists, as the sentences every surface shows.
 *
 * Exported because the Scope tab's preview panel renders the same two lists, and because
 * a test should be able to assert what is in each without parsing the block.
 *
 * Every item goes through `describeScopeEntry` or the label equivalents, so nothing is
 * ever shown as bare text. An entry reading `acme.com` that silently means "and every
 * subdomain" is the misread this whole model exists to prevent, and this is the one place
 * it is fixed for every surface at once.
 *
 * Deduplicated by rendered sentence, and — the rule with teeth — **a `host` entry whose
 * host a hand label also names is not mentioned at all.** The label speaks for that host,
 * in both directions:
 *
 * - Opposite effects are a flat contradiction on the page. `out`/`host`/`blog.acme.test`
 *   with an `in` label on `blog.acme.test` would otherwise render the host under *both*
 *   headings — the effective state is `in`, correctly, but the authorization text the
 *   agent reads would say two things. The label wins (D5), so the entry is silent.
 * - Equal effects are redundant rather than contradictory, and the entry is still
 *   silent, because the two sentences state the same reach — "that host only" — and
 *   differ only in provenance, which the agent has no use for.
 *
 * **Only a `host` entry is suppressed, and only on an exact value match.** A `subtree`
 * entry covering a promoted host is not a contradiction and stays: `out`/`subtree`/
 * `labs.acme.test` with an `in` label on `x.labs.acme.test` is two true statements, and
 * dropping the entry would stop telling the agent that the rest of that subtree is
 * excluded. The same holds when a subtree's own apex is labelled — the entry still
 * reaches every host under it, so it keeps saying so.
 */
export const scopeListsOf = (
  scope: ScopeForPrompt,
): {
  readonly inScope: readonly string[];
  readonly outOfScope: readonly string[];
} => {
  const inScope: string[] = [];
  const outOfScope: string[] = [];

  const push = (state: "in" | "out", sentence: string) => {
    const list = state === "in" ? inScope : outOfScope;
    if (!list.includes(sentence)) list.push(sentence);
  };

  /*
   * The hosts a hand label names, which is what decides them whatever the entries say.
   *
   * Both sides are already normalised through `normaliseHost` — an entry value on write,
   * a label key on write — so an exact string comparison is the whole test, and it is
   * the same comparison the ladder itself makes when it looks a label up by host.
   */
  const labelledHosts = new Set(scope.hostLabels.map((label) => label.host));

  for (const entry of scope.entries) {
    if (entry.kind === "host" && labelledHosts.has(entry.value)) continue;
    push(entry.effect, describeScopeEntry(entry));
  }
  for (const label of scope.hostLabels) {
    // A host label reaches that host and everything recorded on it, which is narrower
    // than a subtree and is rendered as what it is rather than as an apex.
    push(label.state, `${label.host} (that host only, set by hand)`);
  }
  for (const labelled of scope.assetLabels) {
    push(
      labelled.label.state,
      `${labelled.identity} (that one asset, set by hand)`,
    );
  }

  return { inScope, outOfScope };
};

/** One service as the block names it, with what holds for it. */
export interface ServiceForPrompt {
  readonly contextId: string;
  /** An agent's words. */
  readonly name: string;
  /** `host:port`, or null when it is not known or it is a host's files. */
  readonly address: string | null;
  readonly permission: ServicePermission;
}

/** What agents may do with what they reach through in-scope hosts, as the store answers it. */
export interface ServicesForPrompt {
  /** The target's option. */
  readonly target: ServiceOption;
  /** Whether the operator set one, for the target or for a service. */
  readonly anySet: boolean;
  /** Every service of the target, oldest first. */
  readonly services: readonly ServiceForPrompt[];
}

/** What every target has until the operator sets another. */
export const NOTHING_SET: ServicesForPrompt = {
  target: DEFAULT_SERVICE_OPTION,
  anySet: false,
  services: [],
};

/**
 * What `full_access` says, to both audiences and word for word the operator's (round
 * access1). An agent took every limit it read near it for one on this too, so where it holds
 * for all there is nothing else on the subject.
 */
export const FULL_ACCESS_TEXT =
  "What you reach through an in-scope host counts as in scope, as long as you reach it through that host. This includes what a page of that host loads in a user's browser. Addresses such as 127.0.0.1, localhost or a private IP or domain, seen from that host, belong to the target's network, not to the network of the PC you run on: never send requests to them directly. A service that belongs to another company is not part of the target, even when you can reach it this way.";

/**
 * bit's one sentence after the operator's text (review 1, M1): a page of an in-scope host that
 * loads an excluded one would otherwise read as opening it, until it was recorded.
 */
const EXCLUDED_STAYS_OUT =
  "A host the scope explicitly excludes stays out, also when you reach it this way.";

const FULL_ACCESS = `${FULL_ACCESS_TEXT} ${EXCLUDED_STAYS_OUT}`;

/** The same where it holds for the services listed above it and not for the rest. */
const FULL_ACCESS_THERE = FULL_ACCESS.replace(
  "What you reach through",
  "What you reach there through",
);

/** What holds and sets no limit: the option, or the operator's scope. */
type OpenPermission = "full_access" | "in_scope";
type LimitedPermission = Exclude<HeldPermission, OpenPermission>;
const isOpen = (holds: HeldPermission): holds is OpenPermission =>
  holds === "full_access" || holds === "in_scope";

/** What each limiting option lets an agent do, in the words of whoever reads it. */
const OPTION_RULES: Readonly<
  Record<ScopeAudience, Readonly<Record<LimitedPermission, string>>>
> = {
  worker: {
    report_only:
      "Prove that the bug reaches it and how, with as few harmless requests as that takes: one answer from a service, or one harmless file. A listing or an index is that answer too: do not open what it names. Do nothing further there.",
    excluded:
      "Closed to tests. Send nothing that ends up there, straight or through the asset: no request that makes the asset call it, open it or pass something on to it, not even to prove or repeat that the bug reaches it. Test the asset itself only in ways that do not reach it. When your intent can't be settled without it, end it as Inconclusive with the reason other, and say that the operator excluded it.",
  },
  planner: {
    report_only:
      "An intent may prove that the bug reaches it and how, with as few harmless requests as that takes. That proof is the bug's impact, and it is enough. Once something answered or a file came back, plan nothing further there, whatever it is: no other route, file, listing or method, and no other service through it. An open question about it does not change that.",
    excluded:
      "Closed to tests. Plan nothing that sends a request there, straight or through the asset, not even to prove or repeat that the bug reaches it. What is recorded of it stands. Plan tests of the asset itself only where they do not reach it.",
  },
};

/** How wide a line of the rules may be. */
const RULES_WRAP_AT = 90;

/** Text wrapped to that width, its first line after `first` and the others after `next`. */
const wrapped = (text: string, first = "", next = ""): string => {
  const lines: string[] = [];
  let current = first;
  let empty = true;
  for (const word of text.split(" ")) {
    if (!empty && current.length + 1 + word.length > RULES_WRAP_AT) {
      lines.push(current);
      current = next;
      empty = true;
    }
    current = empty ? `${current}${word}` : `${current} ${word}`;
    empty = false;
  }
  return [...lines, current].join("\n");
};

/** One rule as a list item, wrapped under its dash. */
const rule = (text: string): string => wrapped(text, "- ", "  ");

/** An option's word as the block and the reads give it. */
export const heldPermissionWord = (holds: HeldPermission): string =>
  holds === "in_scope" ? "in scope" : holds;

/** Most allowed first: the order the block names other limiting options in. */
const LIMITED_ORDER: readonly LimitedPermission[] = ["report_only", "excluded"];

const NAME_MAX = 60;

const serviceLine = (service: ServiceForPrompt): string => {
  const name = service.name.replace(/\s+/gu, " ").trim();
  return `  - ${service.contextId} "${neutraliseTag(
    name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name,
  )}"${service.address === null ? "" : ` ${service.address}`}`;
};

/**
 * What an agent may do with a service or files it reaches only through an in-scope asset
 * (execution contexts): the part of the block that says so, most important first.
 * Harness-neutral. The target's option, then each service for which something else holds,
 * under the option that does, whatever the reason: a service behind an excluded one is
 * excluded for an agent as if it said so itself.
 *
 * What is open (`full_access`, or in scope by the operator's scope) and what is limited are
 * two paragraphs, and each says what it is about, because an agent reads a limit as said of
 * whatever stands near it. Only one of them speaks of "everything else".
 *
 * It is here and not in the role prompts because it is authorization: inside the block that
 * is "highest priority" and never cut. A running worker is told a change with this whole
 * part, so what it holds is always one text and never a difference to apply.
 */
export const reachedThroughRules = (
  audience: ScopeAudience,
  services: ServicesForPrompt = NOTHING_SET,
): string => {
  const rules = OPTION_RULES[audience];
  const { target } = services;
  const others = LIMITED_ORDER.flatMap((holds) => {
    const its = services.services.filter(
      (each) => each.permission.holds === holds && holds !== target,
    );
    return its.length === 0 ? [] : [{ holds, its }];
  });
  const named = others.flatMap(({ holds, its }) => [
    rule(
      `${holds}, for ${its.length === 1 ? "this one" : "these"} instead: ${rules[holds]}`,
    ),
    ...its.map(serviceLine),
  ]);
  if (isOpen(target))
    return others.length === 0
      ? wrapped(FULL_ACCESS)
      : [
          wrapped(FULL_ACCESS),
          "",
          wrapped(
            "Less is allowed for the services listed here, and for what is reached through them. Every rule of this list is about them alone:",
          ),
          ...named,
          ...limitsOf(
            audience,
            others.every(({ holds }) => holds === "excluded"),
            true,
          ),
        ].join("\n");

  const open = services.services.filter((each) =>
    isOpen(each.permission.holds),
  );
  // Everything is closed: the first sentence says so. Two live workers, asked for a service
  // no list named, read "excluded" as said of the one service that was listed.
  const closed = target === "excluded" && others.length === 0;
  const reached = audience === "worker" ? "you reach" : "is reached";
  const limited = [
    rule(
      `${target}, for ${others.length === 0 ? "all of it" : "everything not named below"}, recorded yet or not: ${rules[target]}`,
    ),
    ...named,
    ...limitsOf(audience, closed, open.length > 0),
  ];
  if (open.length > 0)
    return [
      `full_access, for ${open.length === 1 ? "this service" : "these services"} only:`,
      ...open.map(serviceLine),
      wrapped(FULL_ACCESS_THERE),
      "",
      wrapped(
        `Everything else that ${reached} only through an in-scope asset${closed ? " is closed to tests, on every host of this target: each service behind it, and" : ": a service behind it, or"} its host's own files (an SSRF, a path traversal, a proxy). Every rule of this list is about that alone:`,
      ),
      ...limited,
    ].join("\n");
  return [
    closed
      ? `What ${reached} only through an in-scope asset, and is not in scope itself, is closed to
tests, on every host of this target: each service behind it, and its host's own files
(an SSRF, a path traversal, a proxy).`
      : `What ${reached} only through an in-scope asset, and is not in scope itself: a service
behind it, or its host's own files (an SSRF, a path traversal, a proxy).`,
    ...limited,
  ].join("\n");
};

/**
 * Seen live: a worker opened an excluded service because its intent, planned while reading
 * was still allowed, asked for just that, and no constraint said otherwise. Another took the
 * goal, to find out what can be reached, as leave to do so.
 */
const GOES_BEFORE_INTENT =
  "The operator decides this, and it goes before your intent and the goal, which may have been written when more was allowed. Leave out what they ask beyond it. It is not one of the constraints: name none for it and propose none.";

const QUOTED_AGREEMENT: Readonly<Record<ScopeAudience, string>> = {
  worker:
    "An agreement of the operator's that your task quotes holds for that task.",
  planner:
    "When a directive or a note quotes the operator agreeing to more, put their words in the intent's question: an agreement quoted in a task holds for that task, and nowhere else.",
};

const DO_NOT_ASK =
  "Do not ask the operator about it, nor hold an intent for their approval because of it. Note what you left out and go on.";

/**
 * What `report_only` does not limit. Seen live: once a traversal had shown the
 * store behind a shop's `/media/`, planners closed every page under `/media/` to tests, those
 * the shop serves to anyone included. Not said of `excluded`, which closes those too.
 */
const NORMAL_USE: Readonly<Record<ScopeAudience, string>> = {
  worker:
    "report_only limits only what a bug opens up. What the asset serves in normal use is the asset's own, even where such a service or such files answer it: test that as you test the asset.",
  planner:
    "report_only limits only what a bug opens up. What the asset serves in normal use is the asset's own, even where such a service or such files answer it: plan tests of that as of the asset.",
};

/** What holds under every option, how a worker reports, and how one may be allowed more. */
const LIMITS: Readonly<Record<ScopeAudience, readonly string[]>> = {
  worker: [
    GOES_BEFORE_INTENT,
    NORMAL_USE.worker,
    "Report what the bug reached with that bug, in the connections of record_observation.",
    "Never, under any option: change data there, scan ports or addresses, use credentials found there, or go on in a service that seems to belong to someone else, such as a cloud or SaaS provider.",
    "Never send a request straight to its address, only through the asset: to you, 127.0.0.1 and localhost are the operator's own machine, not the target's.",
    QUOTED_AGREEMENT.worker,
  ],
  planner: [
    NORMAL_USE.planner,
    "Never, under any option: plan to change data there, scan ports or addresses, use credentials found there, or go on in a service that seems to belong to someone else, such as a cloud or SaaS provider.",
    "No request goes straight to its address, only through the asset: to an agent, 127.0.0.1 and localhost are the operator's own machine, not the target's.",
    DO_NOT_ASK,
    QUOTED_AGREEMENT.planner,
  ],
};

/**
 * The limits where everything is excluded. The ones above say how to go through the asset,
 * and what to do and leave there: read next to "excluded" they were taken, live, as leave to
 * go through it after all.
 */
const CLOSED_LIMITS: Readonly<Record<ScopeAudience, readonly string[]>> = {
  worker: [
    GOES_BEFORE_INTENT,
    "What a bug had reached before it was excluded is still reported with that bug, in the connections of record_observation.",
    "Never send a request straight to its address either: to you, 127.0.0.1 and localhost are the operator's own machine, not the target's.",
    QUOTED_AGREEMENT.worker,
  ],
  planner: [DO_NOT_ASK, QUOTED_AGREEMENT.planner],
};

/**
 * The limits as list items. Beside services on `full_access` (`besideOpen`) "under any
 * option" would be read as said of those too.
 */
const limitsOf = (
  audience: ScopeAudience,
  closed: boolean,
  besideOpen: boolean,
): readonly string[] =>
  (closed ? CLOSED_LIMITS : LIMITS)[audience].map((text) =>
    rule(
      besideOpen ? text.replace("Never, under any option:", "Never:") : text,
    ),
  );

/**
 * The end of the block: what holds for a host outside the list that an agent would reach
 * itself. Where something is open it reads, for an agent in a hurry, as the opposite of the
 * part above, so there whom it is about comes first (round access1).
 */
const scopeEnd = (
  audience: ScopeAudience,
  services: ServicesForPrompt,
): string => {
  const anyOpen =
    isOpen(services.target) ||
    services.services.some((each) => isOpen(each.permission.holds));
  if (anyOpen)
    return wrapped(
      audience === "worker"
        ? "Only for a host you would reach directly, not through an in-scope host: when it is outside the in-scope list, discovering it does not grant authorization. Record it with record_asset, send nothing straight to it, and move on."
        : "Only for a host an agent would reach directly, not through an in-scope host: when it is outside the in-scope list, discovering it does not grant authorization. Do not plan requests straight to it.",
    );
  return [
    "Discovering a host outside the in-scope list does not grant authorization.",
    "This is about a host an agent can reach itself.",
    audience === "worker"
      ? "Record it with record_asset and move on; do not derive intents for it."
      : // The planner has no `record_asset` — it is a worker tool, because a discovery's
        // provenance needs an attempt — so it is told what not to do and nothing it
        // cannot do. An instruction naming a tool the model has no access to is a turn
        // spent discovering that.
        "Do not derive intents for it.",
  ].join("\n");
};

/**
 * What a running agent's block says of reached services now, with the block's end: the end
 * changes with the option too, and the one it started with would contradict the new rules.
 */
export const reachedThroughPart = (
  audience: ScopeAudience,
  services: ServicesForPrompt,
): string =>
  `${reachedThroughRules(audience, services)}\n\n${scopeEnd(audience, services)}`;

/**
 * The block, or `undefined` when there is nothing in scope.
 *
 * `undefined` rather than an empty string, so a caller has to decide what to do about the
 * absence rather than concatenating a blank line and moving on.
 */
export const renderScopeBlock = (input: {
  readonly scope: ScopeForPrompt;
  readonly audience: ScopeAudience;
  /** Left out where nothing can be set: the rule every target starts with. */
  readonly services?: ServicesForPrompt | undefined;
}): string | undefined => {
  const { inScope, outOfScope } = scopeListsOf(input.scope);
  const services = input.services ?? NOTHING_SET;

  /*
   * The first of D6's three rules, and the one with teeth.
   *
   * Nothing authorized means no block at all — not a block saying nothing is authorized.
   * Every target that existed before migration `0022` has empty scope tables, including
   * the fixtures in `run/supervisor.test.ts`, and a block reading "In scope: (nothing)"
   * would tell all of their agents they may touch nothing.
   *
   * Note what this does *not* do: the default-is-out rule still holds for the labels and
   * for the view. It simply does not get spoken aloud to an agent, because "out by
   * default" is a labelling convention and not an instruction.
   */
  if (inScope.length === 0)
    return services.anySet
      ? [
          SCOPE_BLOCK_MARKER,
          reachedThroughRules(input.audience, services),
        ].join("\n")
      : undefined;

  const lines: string[] = [
    SCOPE_BLOCK_MARKER,
    ...renderList("In scope", inScope),
  ];
  if (outOfScope.length > 0) {
    // Omitted entirely when empty rather than rendered as an empty heading: "Explicitly
    // OUT of scope:" with nothing after it reads as a truncation.
    lines.push(...renderList("Explicitly OUT of scope", outOfScope));
  }
  lines.push("", reachedThroughRules(input.audience, services), "");
  lines.push(scopeEnd(input.audience, services));
  return lines.join("\n");
};
