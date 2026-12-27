/**
 * What agents may do with what they reach through a host (round contexts4, A24 R9 and R10),
 * mounted against a real `App` over the hand-written control plane: the column in the graph,
 * the control on the panel in every state, the target's own on the Scope page, a refusal,
 * the keyboard, and a change that comes from elsewhere. Asserted on strings, never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  PERMISSION_SET_HEADLINE,
  PermissionRefused,
  Unauthenticated,
  type ContextPermissionView,
  type SurfaceContextsView,
  type SurfaceContextView,
} from "@bit/contracts";

import {
  App,
  ASSETS_REFRESH_MS,
  OBSERVATIONS_REFRESH_MS,
} from "../../src/lib/app.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import Scope from "../../src/lib/screens/Scope.svelte";
import SurfaceGraph from "../../src/lib/screens/SurfaceGraph.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  emptyScope,
  goalView,
  liveCursor,
  liveItem,
  ok,
  refused,
  targetSummary,
  targetView,
  unreachable,
} from "../fakeServer";
import {
  DATABASE,
  PRINT_ROOM,
  REACHED,
  REACHED_TREE,
  may,
  setBy,
  thing,
  viewOf,
} from "../reachedFixtures";

import { click, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const flat = (node: Element | null | undefined): string =>
  (node?.textContent ?? "").replace(/\s+/gu, " ").trim();
const text = (selector: string): string =>
  flat(document.querySelector(selector));
const PANEL = '[aria-label="Reached through a host"]';
const MAY = `${PANEL} section[aria-labelledby="agents-may"]`;
const TARGET = 'section[aria-labelledby="target-option"]';
const radios = (): HTMLButtonElement[] => [
  ...document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
];
const radio = (words: string): HTMLButtonElement => {
  const found = radios().find((each) => flat(each).startsWith(words));
  if (found === undefined) throw new Error(`no radio "${words}"`);
  return found;
};
/** Each choice as a reader meets it: chosen, off, and its words. */
const choices = (): string[] =>
  radios().map(
    (each) =>
      `${each.getAttribute("aria-checked") === "true" ? "●" : "○"}${each.getAttribute("aria-disabled") === "true" ? " off" : ""} ${flat(each)}`,
  );
const agents = (id: string): string =>
  text(`.row[data-node="${id}"] .cell.agents`);
const sent = (fake: FakeServer): unknown[] =>
  fake.calls
    .filter((each) => each.method === "setServicePermission")
    .map((each) => each.args[2]);

/** What the server holds: a test replaces it, and every read answers with it. */
interface Held {
  contexts: readonly SurfaceContextView[];
  target: SurfaceContextsView["target"];
}
const open = async (
  path: string,
  held: Held,
  setup: (fake: FakeServer) => void = () => {},
) => {
  const fake = new FakeServer();
  fake.surfaceTree = { nodes: REACHED_TREE, counts: [], unplacedPositives: 0 };
  fake.onTarget = (_url, id) => ok(targetView(targetSummary({ id, name: id })));
  fake.onGoals = () =>
    ok({
      goals: [goalView({ goalId: "goal_1", title: "Solve this lab." })],
    });
  fake.onScope = () => ok(emptyScope());
  fake.onSurfaceContexts = (_url, _target, goal) =>
    ok(viewOf(goal ?? null, held.contexts, held.target));
  setup(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("lab");
  await settle();
  await applyPlace(app, parsePath(path));
  await settle();
  mounted = mountInto(path.includes("surface") ? SurfaceGraph : Scope, { app });
  await settle();
  await settle();
  return { app, fake, clock, held };
};
const holding = (
  contexts: readonly SurfaceContextView[] = REACHED,
  target: SurfaceContextsView["target"] = {
    option: "report_only",
    lastSet: null,
  },
): Held => ({ contexts, target });
const panelOf = (
  permission: ContextPermissionView,
  setup?: (fake: FakeServer) => void,
) =>
  open(
    "/t/lab/surface?reached=ctx_one",
    holding([thing("ctx_one", "print room", { permission })]),
    setup,
  );
const live = async (fake: FakeServer): Promise<void> => {
  fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
  await settle();
  await settle();
};
const record = (sequence: number, headline: string) =>
  liveItem({
    id: `record:r${String(sequence)}`,
    sequence,
    kind: "record.other",
    headline,
  });
const fire = async (clock: FakeCountdown): Promise<void> => {
  for (const each of clock.live.filter(
    (one) => one.ms === OBSERVATIONS_REFRESH_MS || one.ms === ASSETS_REFRESH_MS,
  ))
    each.fire();
  await settle();
  await settle();
};

describe("the column (R2)", () => {
  test("names what holds and why, on every row", async () => {
    await open(
      "/t/lab/surface?q=has%3Areached",
      holding([
        PRINT_ROOM,
        {
          ...DATABASE,
          permission: may({ holds: "full_access", because: "front" }),
        },
        thing("ctx_follows", "backend"),
        thing("ctx_out", "billing", {
          permission: may({
            own: "full_access",
            holds: "excluded",
            because: "scope_out",
          }),
        }),
        thing("ctx_in", "shop", {
          permission: may({ holds: "in_scope", because: "scope_in" }),
        }),
        thing("ctx_images", "image store", { status: null, impact: null }),
      ]),
    );
    expect(text(".row.heading .agents")).toBe("Agents may");
    expect(
      [
        "ctx_print",
        "ctx_db",
        "ctx_follows",
        "ctx_out",
        "ctx_in",
        "ctx_images",
      ].map(agents),
    ).toEqual([
      "Full access its own option",
      "Full access limited by print room",
      "Report only follows the target",
      "Excluded by the scope",
      "In scope",
      // Another goal recorded it: what agents may do with it is the target's.
      "Report only follows the target",
    ]);
  });
});

describe("the control on the panel (R9)", () => {
  test("following the target: what that means now, and that bit blocks nothing", async () => {
    await panelOf(may());
    expect(choices()).toEqual([
      "● Follows the target (Report only)",
      "○ Full access",
      "○ Report only",
      "○ Excluded",
    ]);
    expect(text(`${MAY} .now`)).toBe(
      "Prove that the bug reaches it and how, and report that.",
    );
    expect(text(MAY)).toContain(
      "This is an instruction to the agents: bit does not block requests.",
    );
    expect(document.querySelector(`${MAY} .history`)).toBeNull();
  });

  test("an option of its own, with who set it, their words and the chat they were said in", async () => {
    await panelOf(
      may({
        own: "full_access",
        holds: "full_access",
        because: "own",
        history: [
          setBy("full_access", 0, "You can read the print room."),
          setBy(null, 60),
          setBy("excluded", 120),
        ],
      }),
    );
    expect(choices()[0]).toBe("○ Follows the target (Report only)");
    expect(choices()[1]).toBe("● Full access");
    expect(text(`${MAY} .now`)).toBe(
      "Test it like any host in scope, but only through the way in.",
    );
    expect(
      [...document.querySelectorAll(`${MAY} .history .set`)].map(flat),
    ).toEqual([
      "Full access · the goal agent, from the goal chat just now “You can read the print room.”",
      "Follows the target · you 1h ago",
      "Excluded · you 2h ago",
    ]);
    expect(
      document.querySelector(`${MAY} .history a`)?.getAttribute("href"),
    ).toBe("/t/lab/goals/goal_1/chat?session=gs_1");
  });

  test("an old Read only stays in the history, under the Report only it became, and is no choice", async () => {
    const was = setBy("read_only", 60, "You can read the print room.");
    await panelOf(
      may({
        own: "report_only",
        because: "own",
        history: [{ ...was, option: "report_only" }, was],
      }),
    );
    expect(choices()).toEqual([
      "○ Follows the target (Report only)",
      "○ Full access",
      "● Report only",
      "○ Excluded",
    ]);
    expect(
      [...document.querySelectorAll(`${MAY} .history .set`)].map(flat),
    ).toEqual(
      ["Report only", "Read only"].map(
        (option) =>
          `${option} · the goal agent, from the goal chat 1h ago “You can read the print room.”`,
      ),
    );
  });

  test("a long history starts with the newest three", async () => {
    await panelOf(
      may({
        own: "full_access",
        holds: "full_access",
        because: "own",
        history: [1, 2, 3, 4, 5].map((at) =>
          setBy(at % 2 === 1 ? "full_access" : "excluded", at),
        ),
      }),
    );
    const lines = () => document.querySelectorAll(`${MAY} .set`).length;
    expect(lines()).toBe(3);
    const more = document.querySelector(`${MAY} .history .text`)!;
    expect(flat(more)).toBe("Show all 5");
    click(more);
    await settle();
    expect(lines()).toBe(5);
  });

  const behind = (
    front: ContextPermissionView,
    own: ContextPermissionView,
  ): Held =>
    holding([
      { ...PRINT_ROOM, permission: front },
      { ...DATABASE, permission: own },
    ]);

  test("behind a service that is Report only: more is locked, and the sentence names it", async () => {
    const { fake } = await open(
      "/t/lab/surface?reached=ctx_db",
      behind(may(), may()),
    );
    expect(choices()).toEqual([
      "● Follows the target (Report only)",
      "○ off Full access",
      "○ Report only",
      "○ Excluded",
    ]);
    expect(text(`${MAY} .now`)).toBe(
      "Reached through print room, which is Report only. It can’t be allowed more than that. Prove that the bug reaches it and how, and report that.",
    );
    click(radio("Full access"));
    await settle();
    expect(sent(fake)).toEqual([]);
    click(radio("Excluded"));
    await settle();
    expect(sent(fake)).toEqual([{ contextId: "ctx_db", option: "excluded" }]);
  });

  test("behind an Excluded one: Excluded too, and its own option is kept", async () => {
    await open(
      "/t/lab/surface?reached=ctx_db",
      behind(
        may({ own: "excluded", holds: "excluded", because: "own" }),
        may({ own: "full_access", holds: "excluded", because: "front" }),
      ),
    );
    expect(choices()).toEqual([
      "○ Follows the target (Report only)",
      "● off Full access",
      "○ off Report only",
      "○ Excluded",
    ]);
    expect(text(`${MAY} .now`)).toBe(
      "Reached through print room, which is Excluded. Until that changes, this is Excluded too. Its own option, Full access, is kept and applies again once that changes. Send nothing towards it, not even to prove it.",
    );
  });

  test("behind a Full access one nothing is locked, and no sentence says so", async () => {
    await open(
      "/t/lab/surface?reached=ctx_db",
      behind(
        may({ own: "full_access", holds: "full_access", because: "own" }),
        may(),
      ),
    );
    expect(choices().join()).not.toContain("off");
    expect(text(`${MAY} .now`)).toBe(
      "Prove that the bug reaches it and how, and report that.",
    );
  });

  test("excluded by the target's scope: off, and it leads to the Scope page", async () => {
    const { app, fake } = await panelOf(
      may({ own: "full_access", holds: "excluded", because: "scope_out" }),
    );
    expect(choices().every((each) => each.includes("off"))).toBe(true);
    expect(text(`${MAY} .now`)).toBe(
      "Excluded by the target’s scope: its address is out of scope there, and that is changed on the Scope page. Its own option, Full access, is kept until then. Send nothing towards it, not even to prove it.",
    );
    for (const each of radios()) click(each);
    await settle();
    expect(sent(fake)).toEqual([]);
    click(document.querySelector(`${MAY} .now a`)!);
    await settle();
    expect(pathOf(placeOf(app))).toBe("/t/lab/assets/scope");
  });

  test("in scope: like any host in scope, through the way in; its own option is offered", async () => {
    const { fake } = await open(
      "/t/lab/surface?reached=ctx_one",
      holding([
        thing("ctx_one", "shop", {
          address: "10.0.0.5:80",
          permission: may({ holds: "in_scope", because: "scope_in" }),
        }),
      ]),
      (server) => {
        server.onScope = () =>
          ok(
            emptyScope({
              entries: [
                {
                  entryId: "ent_1",
                  effect: "in",
                  kind: "cidr",
                  value: "10.0.0.0/24",
                  source: "operator",
                  note: null,
                  createdAt: 1,
                },
              ],
            }),
          );
      },
    );
    expect(choices()[0]).toBe("● Follows the target’s scope (In scope)");
    expect(text(`${MAY} .now`)).toBe(
      "Its address is in scope: test it like any host in scope, but only through the way in.",
    );
    click(radio("Report only"));
    await settle();
    expect(sent(fake)).toEqual([
      { contextId: "ctx_one", option: "report_only" },
    ]);
  });

  test("a pick is sent at once, shown while its answer is out, and only once", async () => {
    const { fake, held } = await panelOf(may());
    const land = fake.holdOne("setServicePermission");
    click(radio("Full access"));
    await settle();
    expect(choices()[1]).toBe("● Full access");
    // Not said to hold before the server says so.
    expect(text(`${MAY} .now`)).toBe(
      "Prove that the bug reaches it and how, and report that.",
    );
    click(radio("Excluded"));
    await settle();
    held.contexts = [
      thing("ctx_one", "print room", {
        permission: may({
          own: "full_access",
          holds: "full_access",
          because: "own",
          history: [setBy("full_access", 0)],
        }),
      }),
    ];
    land();
    await settle();
    await settle();
    expect(sent(fake)).toEqual([
      { contextId: "ctx_one", option: "full_access" },
    ]);
    expect(choices()[1]).toBe("● Full access");
    expect(text(`${MAY} .now`)).toBe(
      "Test it like any host in scope, but only through the way in.",
    );
    expect(agents("ctx_one")).toBe("Full access its own option");
    // What is chosen already is no pick.
    click(radio("Full access"));
    await settle();
    expect(sent(fake)).toHaveLength(1);
    click(radio("Follows the target"));
    await settle();
    expect(sent(fake)[1]).toEqual({ contextId: "ctx_one", option: null });
  });

  test("a refusal is the server's words, and the control shows what it holds", async () => {
    const { fake } = await panelOf(may(), (server) => {
      server.onSetServicePermission = () =>
        refused(new PermissionRefused({ detail: "print room is Excluded." }));
    });
    click(radio("Full access"));
    await settle();
    await settle();
    expect(text(`${MAY} [role="alert"]`)).toBe("print room is Excluded.");
    expect(choices()[0]).toBe("● Follows the target (Report only)");
    fake.onSetServicePermission = () => unreachable("gone");
    click(radio("Full access"));
    await settle();
    await settle();
    expect(text(`${MAY} [role="alert"]`)).toBe(
      "No server answered, so it is not known whether it was set.",
    );
  });

  test("the arrows move and pick nothing; one stop for Tab", async () => {
    const { fake } = await panelOf(may());
    expect(radios().map((each) => each.tabIndex)).toEqual([0, -1, -1, -1]);
    radios()[0]!.focus();
    const at = (): string => flat(document.activeElement);
    const seen: string[] = [];
    for (const key of [
      "ArrowDown",
      "ArrowRight",
      "End",
      "ArrowRight",
      "ArrowLeft",
      "Home",
    ]) {
      press(key);
      seen.push(at());
    }
    expect(seen).toEqual([
      "Full access",
      "Report only",
      "Excluded",
      "Follows the target (Report only)",
      "Excluded",
      "Follows the target (Report only)",
    ]);
    await settle();
    expect(sent(fake)).toEqual([]);
  });

  test("one set in the goal chat arrives while the panel is open", async () => {
    const { fake, clock, held } = await panelOf(may());
    await live(fake);
    held.contexts = [
      thing("ctx_one", "print room", {
        permission: may({
          own: "excluded",
          holds: "excluded",
          because: "own",
          history: [setBy("excluded", 0, "Leave the print room alone.")],
        }),
      }),
    ];
    fake.watch.send(record(1, PERMISSION_SET_HEADLINE));
    await settle();
    await fire(clock);
    expect(choices()[3]).toBe("● Excluded");
    expect(text(`${MAY} .history`)).toContain("Leave the print room alone.");
    expect(agents("ctx_one")).toBe("Excluded its own option");
  });

  test("one set while the feed was down is there once it is back, and answers a pick nobody did", async () => {
    const { fake, clock, held } = await panelOf(may());
    await live(fake);
    fake.watch.close({ _tag: "ended" });
    await settle();
    const answers = fake.onSurfaceContexts;
    fake.onSetServicePermission = () => unreachable("gone");
    fake.onSurfaceContexts = () => unreachable("gone");
    click(radio("Full access"));
    await settle();
    await settle();
    expect(text(`${MAY} [role="alert"]`)).toContain("it is not known");
    fake.onSurfaceContexts = answers;
    held.target = { option: "excluded", lastSet: setBy("excluded", 0) };
    held.contexts = [
      thing("ctx_one", "print room", {
        permission: may({ holds: "excluded" }),
      }),
    ];
    clock.latest.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    await settle();
    await settle();
    expect(choices()[0]).toBe("● Follows the target (Excluded)");
    expect(document.querySelector(`${MAY} [role="alert"]`)).toBeNull();
  });
});

describe("the target's own, on the Scope page (R10)", () => {
  test("the three options, how many follow it, and the graph they stand in", async () => {
    const { app } = await open("/t/lab/assets/scope", holding());
    expect(text(`${TARGET} h2`)).toBe("Reached through in-scope hosts");
    expect(choices()).toEqual([
      "○ Full access Test it like any host in scope, but only through the way in.",
      "● Report only Prove that the bug reaches it and how, and report that.",
      "○ Excluded Send nothing towards it, not even to prove it.",
    ]);
    expect(text(`${TARGET} .counts`)).toBe(
      "6 follow this. 1 has its own option. Show them in the graph",
    );
    expect(document.querySelector(`${TARGET} .set`)).toBeNull();
    expect(text(TARGET)).toContain(
      "Running workers are told when you change it. These are instructions to the agents: bit does not block requests.",
    );
    expect(text(TARGET)).not.toMatch(
      /permission|vantage|relationship|context/iu,
    );
    click(document.querySelector(`${TARGET} .counts a`)!);
    await settle();
    expect(app.surfaceGraph.query).toBe("has:reached");
  });

  test("each is counted by what decides for it: one limited by the service in front neither follows nor has its own, and one the scope decides is apart, whatever is set on them", async () => {
    await open(
      "/t/lab/assets/scope",
      holding([
        thing("ctx_a", "a"),
        thing("ctx_b", "b", {
          permission: may({ holds: "excluded", because: "front" }),
        }),
        thing("ctx_c", "c", {
          permission: may({
            own: "full_access",
            holds: "report_only",
            because: "front",
          }),
        }),
        thing("ctx_d", "d", {
          permission: may({
            own: "full_access",
            holds: "excluded",
            because: "scope_out",
          }),
        }),
        thing("ctx_e", "e", {
          permission: may({ holds: "in_scope", because: "scope_in" }),
        }),
      ]),
    );
    expect(text(`${TARGET} .counts`)).toBe(
      "1 follows this. 2 are limited by the service in front of them. 2 go by the lists above. Show them in the graph",
    );
  });

  test("with nothing reached yet it is there, and offers no graph", async () => {
    const { fake } = await open("/t/lab/assets/scope", holding([]));
    expect(text(`${TARGET} .counts`)).toBe(
      "Nothing reached through a host yet.",
    );
    click(radio("Excluded"));
    await settle();
    expect(sent(fake)).toEqual([{ contextId: null, option: "excluded" }]);
  });

  test("a pick is sent at once, and the block the agent gets is read again", async () => {
    const { app, fake, held } = await open("/t/lab/assets/scope", holding());
    const scopes = fake.countOf("scope");
    fake.onScope = () => ok(emptyScope({ promptBlock: "the new block" }));
    held.target = { option: "full_access", lastSet: setBy("full_access", 0) };
    click(radio("Full access"));
    await settle();
    await settle();
    await settle();
    expect(choices()[0]).toStartWith("● Full access");
    expect(text(`${TARGET} .set`)).toBe("Full access · you just now");
    expect(fake.countOf("scope")).toBe(scopes + 1);
    expect(app.viewScope?.promptBlock).toBe("the new block");
    expect(sent(fake)).toHaveLength(1);
  });

  test("a refusal is said under it, and it goes back to what the server holds", async () => {
    await open("/t/lab/assets/scope", holding(), (fake) => {
      fake.onSetServicePermission = () => unreachable("gone");
    });
    click(radio("Excluded"));
    await settle();
    await settle();
    await settle();
    expect(text(`${TARGET} [role="alert"]`)).toBe(
      "No server answered, so it is not known whether it was set.",
    );
    expect(choices()[1]).toStartWith("● Report only");
  });

  test("one set in the goal chat arrives, with the operator's words", async () => {
    const { app, fake, clock, held } = await open(
      "/t/lab/assets/scope",
      holding(),
    );
    await live(fake);
    held.target = {
      option: "excluded",
      lastSet: setBy("excluded", 0, "Stay out of everything inside."),
    };
    fake.onScope = () => ok(emptyScope({ promptBlock: "the new block" }));
    fake.watch.send(record(1, PERMISSION_SET_HEADLINE));
    await settle();
    await fire(clock);
    expect(choices()[2]).toStartWith("● Excluded");
    expect(text(`${TARGET} .set`)).toBe(
      "Excluded · the goal agent, from the goal chat just now “Stay out of everything inside.”",
    );
    expect(app.viewScope?.promptBlock).toBe("the new block");
  });

  test("a scope entry added elsewhere moves the counts and the lists", async () => {
    const { app, fake, clock, held } = await open(
      "/t/lab/assets/scope",
      holding([thing("ctx_a", "a")]),
    );
    await live(fake);
    held.contexts = [
      thing("ctx_a", "a", {
        permission: may({ holds: "excluded", because: "scope_out" }),
      }),
    ];
    fake.onScope = () => ok(emptyScope({ promptBlock: "the new block" }));
    fake.watch.send(record(1, "scope.entry.removed"));
    await settle();
    await fire(clock);
    expect(text(`${TARGET} .counts`)).toBe(
      "0 follow this. 1 goes by the lists above. Show them in the graph",
    );
    expect(app.viewScope?.promptBlock).toBe("the new block");
  });

  test("one set while the feed was down is there once it is back, and answers a pick nobody did", async () => {
    const { fake, clock, held } = await open("/t/lab/assets/scope", holding());
    await live(fake);
    fake.watch.close({ _tag: "ended" });
    await settle();
    fake.onSetServicePermission = () => unreachable("gone");
    click(radio("Full access"));
    await settle();
    await settle();
    await settle();
    expect(text(`${TARGET} [role="alert"]`)).toContain("it is not known");
    held.target = { option: "excluded", lastSet: setBy("excluded", 0) };
    clock.latest.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    await settle();
    expect(choices()[2]).toStartWith("● Excluded");
    expect(document.querySelector(`${TARGET} [role="alert"]`)).toBeNull();
  });

  test("a read that fails says so and can be tried again; one after it leaves what is there", async () => {
    const { app, fake, held } = await open(
      "/t/lab/assets/scope",
      holding(),
      (server) => {
        server.onSurfaceContexts = () => unreachable("gone");
      },
    );
    expect(text(`${TARGET} [role="alert"]`)).toBe("This could not be read.");
    expect(radios()).toHaveLength(0);
    fake.onSurfaceContexts = () => ok(viewOf(null, held.contexts, held.target));
    click(document.querySelector(`${TARGET} .failed button`)!);
    await settle();
    await settle();
    expect(radios()).toHaveLength(3);
    fake.onSurfaceContexts = () => unreachable("gone");
    await app.targetOption.refresh();
    await settle();
    expect(radios()).toHaveLength(3);
  });

  test("an older read that lands last is dropped; an ended session signs out", async () => {
    const { app, fake, held } = await open("/t/lab/assets/scope", holding());
    const landFirst = fake.holdOne("surfaceContexts");
    void app.targetOption.refresh();
    await settle();
    held.target = { option: "excluded", lastSet: null };
    await app.targetOption.refresh();
    held.target = { option: "full_access", lastSet: null };
    landFirst();
    await settle();
    await settle();
    expect(app.targetOption.view?.target.option).toBe("excluded");
    fake.onSurfaceContexts = () =>
      refused(new Unauthenticated({ reason: "expired" }));
    await app.targetOption.refresh();
    expect(app.viewTargetId).toBe("");
  });

  test("another record reads nothing on this page", async () => {
    const { fake, clock } = await open("/t/lab/assets/scope", holding());
    await live(fake);
    const before = fake.countOf("surfaceContexts");
    fake.watch.send(record(1, "Something else"));
    await settle();
    await fire(clock);
    expect(fake.countOf("surfaceContexts")).toBe(before);
  });
});
