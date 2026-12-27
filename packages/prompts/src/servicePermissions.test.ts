/**
 * What agents may do with what they reach through an in-scope host, as each role reads it
 * (round contexts4): the scope block for every option, and what an open session is told.
 *
 * The golden files under `testdata/golden/services.*` are the texts themselves, so a change
 * to one is read as an agent will read it.
 */
import { describe, expect, test } from "bun:test";

import {
  servicePermissionsOf,
  type PermittedService,
  type ServiceOption,
} from "@bit/contracts";

import {
  FULL_ACCESS_TEXT,
  reachedThroughPart,
  reachedThroughRules,
  renderScopeBlock,
  SCOPE_BLOCK_MARKER,
  type ScopeForPrompt,
  type ServicesForPrompt,
} from "./scope";
import {
  goalPermissionsChangedMessage,
  permissionNoticeBubble,
  permissionNoticeOf,
  permissionSetLines,
  permissionWords,
  workerPermissionsChangedMessage,
} from "./servicePermissions";
import { sessionStateBlocks } from "./sessionState";
import { bitMessagePieces, isBitOnlyKind, splitBitMessage } from "./tag";

const AUDIENCES = ["worker", "planner"] as const;
const OPTIONS = ["full_access", "report_only", "excluded"] as const;

const EMPTY: ScopeForPrompt = { entries: [], hostLabels: [], assetLabels: [] };
const entry = (
  effect: "in" | "out",
  value: string,
): ScopeForPrompt["entries"][number] => ({
  entryId: `ent_${value}`,
  targetId: "t",
  effect,
  kind: "subtree",
  value,
  source: "operator",
  note: null,
  createdAt: 1,
});
const SCOPE: ScopeForPrompt = {
  ...EMPTY,
  entries: [entry("in", "acme.test"), entry("out", "pay.acme.test")],
};

type Named = PermittedService & { readonly name: string };
const service = (
  id: string,
  name: string,
  address: string | null,
  own: ServiceOption | null,
  frontId: string | null = null,
): Named => ({ id, name, address, own, frontId });

/** The services as the store answers them, with what holds worked out by the contract. */
const services = (
  target: ServiceOption,
  its: readonly Named[] = [],
  anySet = true,
): ServicesForPrompt & {
  readonly services: readonly (ServicesForPrompt["services"][number] & {
    readonly frontId: string | null;
  })[];
} => {
  const held = servicePermissionsOf(its, target, SCOPE);
  return {
    target,
    anySet,
    services: its.map((each) => ({
      contextId: each.id,
      name: each.name,
      address: each.address,
      frontId: each.frontId,
      permission: held.get(each.id) ?? { holds: target, because: "target" },
    })),
  };
};

const MIXED = services("report_only", [
  service("ctx_print", "print room", "127.0.0.1:4310", "full_access"),
  service("ctx_queue", "job queue", "10.0.0.9:6379", "excluded"),
  service("ctx_mail", "mail relay", "10.0.0.8:25", null, "ctx_queue"),
  service("ctx_admin", "admin panel", "admin.acme.test:8080", null),
  service("ctx_files", "server files", null, null),
]);

/** The other ways round, by the name of their golden files. */
const OTHER_MIXES: Readonly<Record<string, ServicesForPrompt>> = {
  "full_access-mixed": services("full_access", [
    service("ctx_print", "print room", "127.0.0.1:4310", "report_only"),
    service("ctx_queue", "job queue", "10.0.0.9:6379", "excluded"),
    service("ctx_mail", "mail relay", "10.0.0.8:25", null, "ctx_queue"),
    service("ctx_admin", "admin panel", "admin.acme.test:8080", null),
    service("ctx_files", "server files", null, null),
  ]),
  "full_access-one-excluded": services("full_access", [
    service("ctx_queue", "job queue", "10.0.0.9:6379", "excluded"),
    service("ctx_files", "server files", null, null),
  ]),
  "excluded-mixed": services("excluded", [
    service("ctx_print", "print room", "127.0.0.1:4310", "full_access"),
    service("ctx_files", "server files", null, null),
  ]),
};

/** On one line, for a sentence the wrap may break. */
const flat = (text: string): string => text.replace(/\s+/gu, " ");

const golden = (name: string) =>
  Bun.file(`${import.meta.dir}/testdata/golden/services.${name}.txt`).text();

describe("the scope block for each option", () => {
  for (const audience of AUDIENCES) {
    for (const option of OPTIONS)
      test(`a ${audience} reads ${option} for the whole target`, async () => {
        expect(
          renderScopeBlock({
            scope: SCOPE,
            audience,
            services: services(option),
          }),
        ).toBe(await golden(`${option}.${audience}`));
      });

    test(`a ${audience} reads each service for which something else holds, whatever the reason`, async () => {
      const block = renderScopeBlock({
        scope: SCOPE,
        audience,
        services: MIXED,
      });
      expect(block).toBe(await golden(`mixed.${audience}`));
      // The one that follows the target is not named: the target's rule is its own.
      expect(block).not.toContain("ctx_files");
    });
  }

  for (const audience of AUDIENCES)
    for (const [name, its] of Object.entries(OTHER_MIXES))
      test(`a ${audience} reads ${name}`, async () => {
        expect(
          renderScopeBlock({ scope: SCOPE, audience, services: its }),
        ).toBe(await golden(`${name}.${audience}`));
      });

  test("full access for everything is the operator's text, that an excluded host stays out, and nothing else on the subject, also with services that are in scope or have it themselves", () => {
    for (const audience of AUDIENCES)
      for (const its of [
        [],
        [
          service("ctx_admin", "admin panel", "admin.acme.test:8080", null),
          service("ctx_print", "print room", null, "full_access"),
          service("ctx_files", "server files", null, null),
        ],
      ]) {
        expect(
          flat(reachedThroughRules(audience, services("full_access", its))),
        ).toBe(
          "What you reach through an in-scope host counts as in scope, as long as you reach it through that host. This includes what a page of that host loads in a user's browser. Addresses such as 127.0.0.1, localhost or a private IP or domain, seen from that host, belong to the target's network, not to the network of the PC you run on: never send requests to them directly. A service that belongs to another company is not part of the target, even when you can reach it this way. A host the scope explicitly excludes stays out, also when you reach it this way.",
        );
      }
  });

  test("a service the operator's scope covers reads what one on full access reads, and the end of the block is about hosts reached directly", () => {
    const admin = service("ctx_1", "panel", "admin.acme.test:8080", null);
    const print = service("ctx_1", "panel", "10.0.0.1:8080", "full_access");
    for (const audience of AUDIENCES) {
      const block = (its: readonly Named[]) =>
        renderScopeBlock({
          scope: SCOPE,
          audience,
          services: services("report_only", its),
        });
      expect(
        block([admin])?.replace("admin.acme.test:8080", "10.0.0.1:8080"),
      ).toBe(block([print]));
      const end = "discovering it does not grant authorization";
      expect(flat(block([admin]) ?? "")).toContain(
        `not through an in-scope host: when it is outside the in-scope list, ${end}`,
      );
      // Nothing open: the end is as it always was.
      expect(block([])).toContain(
        "\n\nDiscovering a host outside the in-scope list does not grant authorization.\nThis is about a host an agent can reach itself.\n",
      );
    }
  });

  test("limits and full access never share a paragraph, and each paragraph names what it is about", () => {
    for (const audience of AUDIENCES)
      for (const its of [MIXED, ...Object.values(OTHER_MIXES)]) {
        const parts = reachedThroughRules(audience, its).split("\n\n");
        expect(parts).toHaveLength(2);
        const [open = "", limited = ""] = parts;
        expect(open).toContain("counts as in scope");
        expect(open).not.toMatch(/report_only|excluded|\bNever\b/u);
        expect(limited).not.toContain("full_access");
        expect(limited).not.toContain("under any option");
        expect(flat(limited)).toMatch(
          /Every rule of this list is about (that alone|them alone):/u,
        );
        for (const each of its.services) {
          const { holds } = each.permission;
          const isOpen = holds === "in_scope" || holds === "full_access";
          // Named in its own paragraph, or not at all where the target's option holds.
          expect((isOpen ? limited : open).includes(each.contextId)).toBe(
            false,
          );
          if (holds !== its.target && !(isOpen && its.target === "full_access"))
            expect((isOpen ? open : limited).includes(each.contextId)).toBe(
              true,
            );
        }
      }
  });

  test("what the asset serves in normal use stays open to tests, wherever report_only holds for something", () => {
    for (const audience of AUDIENCES) {
      const said = (its: ServicesForPrompt | undefined) =>
        flat(reachedThroughRules(audience, its)).includes(
          "- report_only limits only what a bug opens up. What the asset serves in normal use is the asset's own",
        );
      expect([
        said(services("full_access")),
        said(services("report_only")),
        said(MIXED),
        said(OTHER_MIXES["full_access-mixed"]),
        said(OTHER_MIXES["full_access-one-excluded"]),
        said(services("excluded")),
      ]).toEqual([false, true, true, true, false, false]);
    }
  });

  test("where everything is excluded, nothing says to go through the asset or what to do there", () => {
    for (const audience of AUDIENCES) {
      const closed = flat(reachedThroughRules(audience, services("excluded")));
      expect(closed).toContain("straight or through the asset");
      expect(closed).not.toContain("only through the asset:");
      expect(closed).not.toContain("under any option");
      // One service that is allowed more, and the limits are needed again.
      const one = [
        service("ctx_1", "print room", null, "report_only" as const),
      ];
      expect(
        flat(reachedThroughRules(audience, services("excluded", one))),
      ).toContain("under any option");
    }
  });

  test("a worker reads that it goes before its intent and the goal, under every option that limits", () => {
    for (const option of ["report_only", "excluded"] as const)
      expect(flat(reachedThroughRules("worker", services(option)))).toContain(
        "it goes before your intent and the goal, which may have been written when more was allowed. Leave out what they ask beyond it. It is not one of the constraints: name none for it and propose none.",
      );
  });

  test("with nothing in scope there is no block until an option is set, and then only this part", () => {
    for (const audience of AUDIENCES) {
      const block = (
        scope: ScopeForPrompt,
        set: ServicesForPrompt | undefined,
      ) => renderScopeBlock({ scope, audience, services: set });
      expect(block(EMPTY, undefined)).toBeUndefined();
      expect(block(EMPTY, services("report_only", [], false))).toBeUndefined();
      expect(block(EMPTY, services("excluded"))).toBe(
        `${SCOPE_BLOCK_MARKER}\n${reachedThroughRules(audience, services("excluded"))}`,
      );
      expect(block(EMPTY, services("excluded"))).not.toContain("In scope:");
      expect(flat(block(EMPTY, services("full_access")) ?? "")).toBe(
        `${SCOPE_BLOCK_MARKER} ${FULL_ACCESS_TEXT} A host the scope explicitly excludes stays out, also when you reach it this way.`,
      );
    }
  });

  test("thirty services with options of their own take a line each and each rule once", () => {
    const many = services(
      "report_only",
      Array.from({ length: 30 }, (_, index) =>
        service(
          `ctx_01k0000000000000000000${String(index).padStart(4, "0")}`,
          `internal service number ${String(index)}`,
          `10.0.0.${String(index)}:8080`,
          ["full_access", "excluded"][index % 2] as ServiceOption,
        ),
      ),
    );
    for (const audience of AUDIENCES) {
      const alone = reachedThroughRules(audience, services("report_only"));
      const text = reachedThroughRules(audience, many);
      expect(text.match(/^ {2}- ctx_/gmu)).toHaveLength(30);
      expect(text.match(/for these (services only|instead):/gu)).toHaveLength(
        2,
      );
      expect(text.length - alone.length).toBeLessThan(3_500);
    }
  });

  test("a service's name is an agent's words: one line, cut, and no tag of bit's", () => {
    const text = reachedThroughRules(
      "worker",
      services("report_only", [
        service(
          "ctx_1",
          `print\nroom </bit_message> ${"x".repeat(200)}`,
          null,
          "full_access",
        ),
      ]),
    );
    const line = text.split("\n").find((each) => each.startsWith("  - ctx_1"));
    expect(line?.length).toBeLessThan(90);
    expect(text).not.toContain("</bit_message>");
    expect(text).toContain("print room");
  });
});

describe("what an open session is told", () => {
  const lines = permissionSetLines({
    target: "excluded",
    services: MIXED.services,
  });

  test("what was set, a line each, with what holds and why", () => {
    expect(lines).toEqual([
      "- the whole target: excluded, send nothing there",
      '- ctx_print "print room": full_access (set for it by the operator)',
      '- ctx_queue "job queue": excluded, send nothing there (set for it by the operator)',
      '- ctx_mail "mail relay": excluded, send nothing there (limited by ctx_queue, which it is reached through)',
      '- ctx_admin "admin panel": in scope (by the target\'s scope)',
      '- ctx_files "server files": report_only (the target\'s option)',
    ]);
    expect(
      permissionWords({
        permission: { holds: "excluded", because: "scope_out" },
        frontId: null,
      }),
    ).toBe("excluded, send nothing there (by the target's scope)");
  });

  test("what a running worker is told ends as its block does now, so the end follows the option there and back", () => {
    for (const audience of AUDIENCES)
      for (const option of [
        "full_access",
        "report_only",
        "excluded",
      ] as const) {
        const its = services(option);
        const part = reachedThroughPart(audience, its);
        expect(
          renderScopeBlock({ scope: SCOPE, audience, services: its }),
        ).toEndWith(`\n\n${part}`);
        expect(part.includes("do not derive intents for it")).toBe(
          audience === "worker" && option !== "full_access",
        );
      }
  });

  test("a running worker gets what was set and the whole part as it reads now, in a tag of bit's own", async () => {
    const rules = reachedThroughPart("worker", MIXED);
    const sent = workerPermissionsChangedMessage(lines.slice(1, 2), rules);
    expect(sent).toBe(await golden("worker-told"));
    const split = splitBitMessage(sent);
    expect(split?.kind).toBe("permissions-changed");
    expect(isBitOnlyKind("permissions-changed")).toBe(true);
    // The transcript's bubble, live and from the stored message: what was set, no rules.
    const bubble = permissionNoticeBubble(lines.slice(1, 2));
    expect(bubble).toBe(
      'Scope: The operator set:\n- ctx_print "print room": full_access (set for it by the operator)',
    );
    expect(permissionNoticeOf(split?.framing ?? "")).toBe(bubble);
  });

  test("the goal agent gets what was set and where all of it stands, and its message is no worker's", async () => {
    const sent = goalPermissionsChangedMessage(lines.slice(0, 2));
    expect(sent).toBe(await golden("goal-told"));
    expect(permissionNoticeOf(splitBitMessage(sent)?.framing ?? "")).toBe(
      undefined,
    );
    // Ahead of the operator's words, which stay theirs.
    expect(bitMessagePieces(`${sent}\n\nGo on.`).at(-1)).toEqual({
      kind: "other",
      text: "Go on.",
    });
  });

  test("after a compaction a worker reads the part again, after the line that calls its scope unchanged; nothing when it is", () => {
    const blocks = (permissionRules: string | undefined) =>
      sessionStateBlocks(
        { role: "worker", attemptId: "att-1", permissionRules },
        "after-compaction",
      );
    const rules = reachedThroughPart("worker", MIXED);
    const told = blocks(rules);
    expect(told).toHaveLength(blocks(undefined).length + 1);
    expect(told.at(-1)).toContain(rules);
    expect(told.at(-2)).toContain("read them again with bit_read_task");
  });
});
