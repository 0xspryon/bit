/**
 * The Pi driver against a real `pi --mode rpc` (Pi 1.5.2 measured), with only the model
 * scripted (`piFakeModel.ts`): a temporary `PI_CODING_AGENT_DIR` holds a `models.json`
 * pointing provider `fake` at it, so no credential of the operator's is read.
 *
 * Skipped when `pi` is not on `PATH`.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context, Effect, Exit, Layer, Redacted, Scope, Stream } from "effect";

import {
  AgentHarness,
  SESSION_NOT_FOUND_TAG,
  SESSION_PROCESS_GONE_TAG,
  type HarnessNarration,
  type SessionRef,
  type NarrationDetail,
} from "./agentHarness";
import type { BitSkill } from "../skills/catalogue";
import { renderSkill, type InstalledSkill } from "../skills/skillStore";
import { InstanceId } from "./identity";
import { QUESTION_DISMISSED_MESSAGE } from "./questions";
import {
  fakeModelsJson,
  heldCall,
  noPiLeft,
  releaseCall,
  startFakeModel,
  type FakeModel,
} from "./piFakeModel";
import {
  piConfinementArgs,
  piConfinementOf,
  piHarness,
  type PiHarnessOptions,
} from "./piClient";
import { piSessionFolder, piSessionsRoot } from "./piSessionFiles";
import { PI_THINKING_OPTION } from "./piThinking";
import { processExitMessage } from "./processExit";

/**
 * These tests drive real `pi --mode rpc` processes, several per test when a session is
 * ended and resumed. Pi takes over a second to start (1.3 s measured, 2026-11-10), so
 * bun's 5 s default timed out tests that were otherwise passing.
 */
setDefaultTimeout(20_000);

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;

let model: FakeModel;
let root: string;
let agentDir: string;

beforeAll(() => {
  model = startFakeModel();
  root = mkdtempSync(join(tmpdir(), "bit-pi-client-"));
  agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
});

afterAll(async () => {
  await closeCommon();
  await model.stop();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Every role's entry on both drivers as `full`: the sessions these tests open run Pi's
 * shell and file tools, which a session handed nothing no longer gets (Follow-ups H).
 */
const FULL = { "claude-code": "full", pi: "full" } as const;

const S = (steps: readonly unknown[]): string =>
  `SCRIPT:${JSON.stringify(steps)}`;

interface Fixture {
  readonly harness: AgentHarness["Service"];
  readonly scope: Scope.Closeable;
  /** Where Pi keeps this fixture's sessions: its default folder for {@link work}. */
  readonly sessionDir: string;
  readonly records: string;
  readonly work: string;
}

let counter = 0;

/** A harness layer of its own, on fresh folders; the scope is the test's to close. */
const fixture = async (
  overrides: Partial<PiHarnessOptions> = {},
  folders?: { records: string; work: string },
): Promise<Fixture> => {
  counter += 1;
  const base = join(root, `f${String(counter)}`);
  const records = folders?.records ?? join(base, "records");
  const work = folders?.work ?? join(base, "work");
  const sessionDir = piSessionFolder(piSessionsRoot(agentDir), work);
  mkdirSync(work, { recursive: true });
  const scope = await Effect.runPromise(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      piHarness({
        instanceId: InstanceId.make("pi-test"),
        displayName: "Pi test",
        agentDir,
        recordDirectory: records,
        stopBounds: { terminateGrace: 1_000, killGrace: 1_000, poll: 25 },
        ...overrides,
      }),
      scope,
    ),
  );
  return {
    harness: Context.get(context, AgentHarness),
    scope,
    sessionDir,
    records,
    work,
  };
};

/** Folders for a test that builds its own harnesses on them, one after the other. */
const newFolders = (): { records: string; work: string } => {
  counter += 1;
  const base = join(root, `f${String(counter)}`);
  return { records: join(base, "records"), work: join(base, "work") };
};

/** The harness of the tests that need nothing of their own from one: see {@link shared}. */
let common: Fixture | undefined;
const ownClose = new WeakMap<Scope.Closeable, () => Promise<void>>();

/**
 * One harness for every test that takes it as it comes, as one server's is for all its
 * sessions: building one starts Pi twice (its version, its list) before a test begins.
 *
 * What a test does stays its own: a folder of its own to work in, sessions of its own, and
 * a scope of its own for what it listens to. {@link close} ends every session it opened, so
 * the records folder is empty again for the next test; were anything left in it — an end
 * that failed — the harness is closed and the next test builds a new one.
 *
 * Not for a test of the harness's own start, close, options or list, nor of a restart.
 */
const shared = async (): Promise<Fixture> => {
  common ??= await fixture();
  const { harness, records } = common;
  counter += 1;
  const work = join(root, `f${String(counter)}`, "work");
  mkdirSync(work, { recursive: true });
  const scope = await Effect.runPromise(Scope.make());
  /** The sessions as handed out: `endSession` knows one by its object, not its id. */
  const opened: SessionRef[] = [];
  ownClose.set(scope, async () => {
    for (const ref of opened) await Effect.runPromise(harness.endSession(ref));
    await Effect.runPromise(Scope.close(scope, Exit.void));
    if (!(await noPiLeft(records))) await closeCommon();
  });
  return {
    harness: {
      ...harness,
      createSession: (input) =>
        Effect.tap(harness.createSession(input), (ref) =>
          Effect.sync(() => opened.push(ref)),
        ),
    },
    scope,
    sessionDir: piSessionFolder(piSessionsRoot(agentDir), work),
    records,
    work,
  };
};

const closeCommon = async () => {
  const last = common;
  common = undefined;
  if (last !== undefined)
    await Effect.runPromise(Scope.close(last.scope, Exit.void));
};

const close = (fixtureValue: Fixture) =>
  ownClose.get(fixtureValue.scope)?.() ??
  Effect.runPromise(Scope.close(fixtureValue.scope, Exit.void));

/** Collects one session's narration in the background. */
const listen = (
  harness: AgentHarness["Service"],
  sessionId: string,
  scope: Scope.Closeable,
) => {
  const seen: HarnessNarration[] = [];
  void Effect.runPromise(
    Effect.forkIn(
      Stream.runForEach(harness.sessionEvents(sessionId), (entry) =>
        Effect.sync(() => {
          seen.push(entry);
        }),
      ),
      scope,
    ),
  );
  return seen;
};

const until = async (
  check: () => boolean,
  what: string,
  ms = 20_000,
): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
};

const details = <T extends NarrationDetail["_tag"]>(
  seen: readonly HarnessNarration[],
  tag: T,
) =>
  seen
    .map((entry) => entry.detail)
    .filter(
      (detail): detail is Extract<NarrationDetail, { _tag: T }> =>
        detail._tag === tag,
    );

const outcomes = (seen: readonly HarnessNarration[]) =>
  seen.flatMap((entry) => (entry.outcome === undefined ? [] : [entry.outcome]));

/** The pid of the one Pi process a fixture recorded. */
const recordedPid = (records: string): number => {
  const [name] = readdirSync(records).filter((file) => file.endsWith(".json"));
  if (name === undefined) throw new Error("no Pi process was recorded");
  return Number(name.replace(/\.json$/, ""));
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Pi itself, asked over RPC with this file's agent folder and nothing else of bit's: the
 * answers by command id. Synchronous: one short process.
 */
const askPi = (
  args: readonly string[],
  commands: readonly { readonly id: string; readonly type: string }[],
  cwd: string = tmpdir(),
): Record<string, { readonly data?: unknown } | undefined> => {
  const ran = spawnSync(
    "pi",
    ["--mode", "rpc", "--offline", "--no-extensions", ...args],
    {
      cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      input: commands.map((each) => JSON.stringify(each)).join("\n") + "\n",
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  const answers: Record<string, { readonly data?: unknown }> = {};
  for (const line of ran.stdout.split("\n")) {
    try {
      const record = JSON.parse(line) as { type?: unknown; id?: unknown };
      if (record.type === "response" && typeof record.id === "string")
        answers[record.id] = record as { readonly data?: unknown };
    } catch {
      // Not a record.
    }
  }
  return answers;
};

const open = (
  harness: AgentHarness["Service"],
  work: string,
  text: string,
  modelId = "fake/fake-1",
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ref = yield* harness.createSession({
        permissions: FULL,
        title: "bit test session",
        model: modelId,
        directory: work,
        sessionId: harness.newSessionId(),
        multiTurn: true,
      });
      return ref;
    }),
  );

/**
 * Without `pi` on PATH these tests cannot run, and a suite that skipped them would pass
 * having checked nothing about the driver (slice 2 review, L7). So a missing `pi` fails
 * here, saying why, unless `BIT_SKIP_PI_TESTS=1` says the skip is meant.
 */
const skipPi = !hasPi && process.env.BIT_SKIP_PI_TESTS === "1";

test.skipIf(hasPi || skipPi)("pi is on PATH for the driver tests", () => {
  throw new Error(
    "`pi` is not on PATH, so piHarness's tests cannot run; install pi-coding-agent, or set BIT_SKIP_PI_TESTS=1 to skip them on purpose",
  );
});

describe.skipIf(!hasPi)("piHarness against a real pi --mode rpc", () => {
  test("the catalogue is Pi's own list, labelled by its names, with windows", async () => {
    const f = await fixture();
    try {
      expect(String(f.harness.instance.driver)).toBe("pi");
      expect(f.harness.instance.models.map((entry) => entry.id)).toEqual([
        "fake/fake-1",
        "fake/fake-2",
        "fake/fake-think",
      ]);
      expect(f.harness.instance.models[0]?.label).toBe("Fake One");
      expect(f.harness.instance.models[1]?.contextLimit).toBe(100_000);
      expect(f.harness.instance.models[1]?.compactionAt).toBe(100_000 - 16_384);
      expect(f.harness.modelProvenance("zai/glm-5.3-flash")).toEqual({
        providerId: "zai",
        modelId: "glm-5.3-flash",
      });
    } finally {
      await close(f);
    }
  });

  test("the operator's MCP servers are read from the instance's agent folder's mcp.json, the file Pi's own MCP client reads (Follow-ups E, items 2 and 3b)", async () => {
    const own = join(root, "agent-mcp");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "models.json"), fakeModelsJson(model.url));
    const f = await fixture({ agentDir: own });
    try {
      const file = join(own, "mcp.json");
      const read = () => Effect.runPromise(f.harness.operatorMcpServers);
      expect(await read()).toEqual({ _tag: "listed", names: [], file });
      writeFileSync(
        file,
        JSON.stringify({
          mcpServers: {
            caido: { command: "caido-mcp", exposure: "direct" },
            off: { command: "x", enabled: false },
          },
        }),
      );
      expect(await read()).toEqual({
        _tag: "listed",
        names: ["caido"],
        file,
      });
    } finally {
      await close(f);
    }
  });

  test("a model that reasons offers exactly the thinking levels Pi says it has, and one that does not offers none", async () => {
    const f = await shared();
    try {
      const think = f.harness.instance.models.find(
        (entry) => entry.id === "fake/fake-think",
      );
      expect(think?.optionDescriptors?.map((each) => each.id)).toEqual([
        PI_THINKING_OPTION,
      ]);
      const offered =
        think?.optionDescriptors?.[0]?.options.map((choice) => choice.id) ?? [];
      expect(offered).toEqual(["default", "low", "high"]);
      // Pi's own answer for the model, from the process that runs it.
      const pi = askPi(
        ["--no-session", "--model", "fake/fake-think"],
        [{ id: "levels", type: "get_available_thinking_levels" }],
      );
      expect(pi.levels?.data).toEqual({ levels: offered.slice(1) });
      for (const plain of ["fake/fake-1", "fake/fake-2"]) {
        expect(
          f.harness.instance.models.find((entry) => entry.id === plain)
            ?.optionDescriptors,
        ).toBeUndefined();
      }
    } finally {
      await close(f);
    }
  });

  test("the catalogue is asked again when bit needs it: a model Pi adds shows on the next ask, and a Pi that cannot answer leaves it unread, with no list of bit's (fup, item 1)", async () => {
    const own = join(root, "agent-ask");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "models.json"), fakeModelsJson(model.url));
    // Pi itself until the flag exists, then a Pi that exits before it lists anything.
    const flag = join(own, "broken");
    const wrapper = join(own, "pi-or-not");
    writeFileSync(
      wrapper,
      `#!/bin/sh\n[ -e '${flag}' ] && exit 3\nexec pi "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const f = await fixture({
      agentDir: own,
      binary: wrapper,
      modelListReuse: "100 millis",
    });
    try {
      const ids = () => f.harness.instance.models.map((entry) => entry.id);
      const ask = () =>
        Effect.runPromise(f.harness.instance.refreshModels ?? Effect.void);
      expect(ids()).toEqual(["fake/fake-1", "fake/fake-2", "fake/fake-think"]);
      const grown = JSON.parse(fakeModelsJson(model.url)) as {
        providers: { fake: { models: Record<string, unknown>[] } };
      };
      const first = grown.providers.fake.models[0] ?? {};
      grown.providers.fake.models.push({
        ...first,
        id: "fake-3",
        name: "Fake Three",
      });
      writeFileSync(join(own, "models.json"), JSON.stringify(grown));
      await Bun.sleep(150);
      await ask();
      expect(ids()).toContain("fake/fake-3");
      expect(f.harness.instance.catalogueRead).toBe(true);
      expect(f.harness.instance.notice).toBeUndefined();

      writeFileSync(flag, "");
      await Bun.sleep(150);
      await ask();
      expect(ids()).toEqual(["fake/fake-1"]);
      expect(f.harness.instance.models[0]?.label).toBeUndefined();
      expect(f.harness.instance.catalogueRead).toBe(false);
      expect(f.harness.instance.notice ?? "").toContain(
        "Pi could not be asked which models it offers",
      );
    } finally {
      await close(f);
    }
  });

  test("a failed ask leaves a running session what Pi last said, and a level switched while the list is unread is sent as stored (fuq, R1-L3, R1-n4)", async () => {
    const own = join(root, "agent-ask-live");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "models.json"), fakeModelsJson(model.url));
    const flag = join(own, "broken");
    const wrapper = join(own, "pi-or-not");
    writeFileSync(
      wrapper,
      `#!/bin/sh\n[ -e '${flag}' ] && exit 3\nexec pi "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const f = await fixture({
      agentDir: own,
      binary: wrapper,
      modelListReuse: "100 millis",
    });
    const sessionId = f.harness.newSessionId();
    try {
      await Effect.runPromise(
        f.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-think",
          directory: f.work,
          sessionId,
          multiTurn: true,
        }),
      );
      const window = async () =>
        (
          await Effect.runPromise(
            f.harness.contextUsage(sessionId, {
              model: "fake/fake-think",
              breakdown: false,
            }),
          )
        ).window;
      const known = await window();
      expect(known).toBeGreaterThan(0);

      // Pi stops answering: the picker's list goes, the running session's window does not.
      writeFileSync(flag, "");
      await Bun.sleep(150);
      await Effect.runPromise(f.harness.instance.refreshModels ?? Effect.void);
      expect(f.harness.instance.catalogueRead).toBe(false);
      expect(
        f.harness.instance.models.find(
          (entry) => entry.id === "fake/fake-think",
        )?.optionDescriptors,
      ).toBeUndefined();
      expect(await window()).toBe(known);

      // Still unread, Pi can run again: a level chosen now is sent as chosen, not dropped
      // for want of a list to check it against. `low`, not Pi's default here (`high`), so
      // a dropped level would show.
      rmSync(flag);
      await Effect.runPromise(
        f.harness.switchModel(sessionId, "fake/fake-think", [
          { id: PI_THINKING_OPTION, value: "low" },
        ]),
      );
      await Effect.runPromise(
        f.harness.prompt(sessionId, S([{ text: "one" }])),
      );
      await Effect.runPromise(f.harness.waitForIdle(sessionId));
      expect(f.harness.instance.catalogueRead).toBe(false);
      expect(model.requests.at(-1)?.reasoningEffort).toBe("low");
      await Effect.runPromise(f.harness.endSession({ id: sessionId }));
    } finally {
      await close(f);
    }
  });

  test("a later answer reaches a running session: after a failed ask, the next one Pi answers is what its window reads (fuq review 1, Q1-L2)", async () => {
    const own = join(root, "agent-ask-later");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "models.json"), fakeModelsJson(model.url));
    const flag = join(own, "broken");
    const wrapper = join(own, "pi-or-not");
    writeFileSync(
      wrapper,
      `#!/bin/sh\n[ -e '${flag}' ] && exit 3\nexec pi "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const f = await fixture({
      agentDir: own,
      binary: wrapper,
      modelListReuse: "100 millis",
    });
    const sessionId = f.harness.newSessionId();
    const ask = async () => {
      await Bun.sleep(150);
      await Effect.runPromise(f.harness.instance.refreshModels ?? Effect.void);
    };
    try {
      await Effect.runPromise(
        f.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-think",
          directory: f.work,
          sessionId,
          multiTurn: true,
        }),
      );
      const window = async () =>
        (
          await Effect.runPromise(
            f.harness.contextUsage(sessionId, {
              model: "fake/fake-think",
              breakdown: false,
            }),
          )
        ).window;
      expect(await window()).toBe(100_000);

      // Pi stops answering: the running session keeps what Pi said at the start.
      writeFileSync(flag, "");
      await ask();
      expect(f.harness.instance.catalogueRead).toBe(false);
      expect(await window()).toBe(100_000);

      // Pi answers again, and now says something new of the session's model.
      const grown = JSON.parse(fakeModelsJson(model.url)) as {
        providers: { fake: { models: Record<string, unknown>[] } };
      };
      for (const entry of grown.providers.fake.models)
        if (entry["id"] === "fake-think") entry["contextWindow"] = 300_000;
      writeFileSync(join(own, "models.json"), JSON.stringify(grown));
      rmSync(flag);
      await ask();
      expect(f.harness.instance.catalogueRead).toBe(true);
      expect(await window()).toBe(300_000);
      await Effect.runPromise(f.harness.endSession({ id: sessionId }));
    } finally {
      await close(f);
    }
  });

  test("a resume at Pi's default while Pi will not list its models still asks Pi's default for the model the session ran (fuq, R1-L3)", async () => {
    const { work } = newFolders();
    const records = join(work, "..", "records");
    const sessionId = crypto.randomUUID();
    const own = join(root, "agent-resume-unread");
    mkdirSync(own, { recursive: true });
    const flag = join(own, "unlisting");
    // Only the catalogue probe fails (`--no-session`, no `--model`): sessions start, and the
    // default-level probe (`--model`) answers.
    const wrapper = join(own, "pi-unlisting");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nif [ -e '${flag}' ]; then case " $* " in *" --no-session "*) case " $* " in *" --model "*) ;; *) exit 3;; esac;; esac; fi\nexec pi "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const first = await fixture({}, { records, work });
    try {
      await Effect.runPromise(
        first.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-think",
          directory: work,
          sessionId,
          multiTurn: true,
          options: [{ id: PI_THINKING_OPTION, value: "low" }],
        }),
      );
      await Effect.runPromise(
        first.harness.prompt(sessionId, S([{ text: "one" }])),
      );
      await Effect.runPromise(first.harness.waitForIdle(sessionId));
      await Effect.runPromise(first.harness.endSession({ id: sessionId }));
      expect(model.requests.at(-1)?.reasoningEffort).toBe("low");
    } finally {
      await close(first);
    }
    const second = await fixture(
      { binary: wrapper, modelListReuse: "100 millis" },
      { records, work },
    );
    try {
      writeFileSync(flag, "");
      await Bun.sleep(150);
      await Effect.runPromise(
        second.harness.instance.refreshModels ?? Effect.void,
      );
      expect(second.harness.instance.catalogueRead).toBe(false);
      await Effect.runPromise(
        second.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-think",
          directory: work,
          resume: sessionId,
          multiTurn: true,
          options: [{ id: PI_THINKING_OPTION, value: "default" }],
        }),
      );
      await Effect.runPromise(
        second.harness.prompt(sessionId, S([{ text: "two" }])),
      );
      await Effect.runPromise(second.harness.waitForIdle(sessionId));
      // Pi's default for this model here (its `medium`, clamped up to `high`), not the
      // `low` the file was left at: the unread list says nothing new about the model.
      expect(model.requests.at(-1)?.reasoningEffort).toBe("high");
      await Effect.runPromise(second.harness.endSession({ id: sessionId }));
    } finally {
      await close(second);
    }
  }, 60_000);

  test("a configured catalogue keeps its order and labels", async () => {
    const f = await fixture({
      models: [{ id: "fake/fake-2", label: "Second" }, { id: "fake/fake-1" }],
    });
    try {
      expect(
        f.harness.instance.models.map((entry) => [entry.id, entry.label]),
      ).toEqual([
        ["fake/fake-2", "Second"],
        ["fake/fake-1", "Fake One"],
      ]);
      expect(f.harness.instance.defaultModel).toBe("fake/fake-2");
    } finally {
      await close(f);
    }
  });

  test("a turn is narrated — streamed reply, thinking, a tool call and its result — and replays the same from the file", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          `hello ${S([
            { tool: "bash", args: { command: "echo from-bash" } },
            { thinking: "considering", text: "all done here", chunks: 3 },
          ])}`,
        ),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the turn's outcome");
      expect(outcomes(seen)).toEqual(["succeeded"]);
      const call = details(seen, "toolCall")[0];
      expect(call?.tool).toBe("bash");
      expect(call?.input).toContain("echo from-bash");
      const result = details(seen, "toolResult")[0];
      expect(result?.callId).toBe(call?.callId ?? "");
      expect(result?.output).toContain("from-bash");
      expect(result?.failed).toBe(false);
      const deltas = details(seen, "delta").filter(
        (delta) => delta.channel === "reply",
      );
      expect(deltas.map((delta) => delta.text).join("")).toBe("all done here");
      const reply = details(seen, "reply")[0];
      expect(reply?.text).toBe("all done here");
      expect(reply?.blockId).toBe(deltas[0]?.blockId ?? "");
      expect(details(seen, "thinking")[0]?.text).toBe("considering");
      const usage = details(seen, "usage");
      expect(usage.length).toBe(2);
      expect(usage[1]?.contextLimit).toBe(200_000);
      expect(usage[1]?.model).toBe("fake/fake-1");

      const status = await Effect.runPromise(f.harness.sessionStatus(ref.id));
      expect(status).toEqual({ activity: "idle", outcome: "succeeded" });

      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(replay.map((entry) => entry.type)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(replay[0]?.text).toContain("hello");
      expect(replay[1]?.parts[0]?._tag).toBe("toolCall");
      expect(replay[2]?.parts[0]?._tag).toBe("toolResult");
      expect(replay[3]?.text).toBe("all done here");
      expect(replay[3]?.model).toBe("fake/fake-1");
      expect(replay[3]?.parts.map((part) => part._tag)).toEqual([
        "thinking",
        "reply",
      ]);

      const context = await Effect.runPromise(
        f.harness.contextUsage(ref.id, {
          model: "fake/fake-1",
          breakdown: false,
        }),
      );
      // The fake reports 100 tokens per message sent and 10 generated: the second call sent
      // four messages (system, user, assistant, tool result).
      expect(context.reading).toBe("measured");
      expect(context.used).toBe(410);
      expect(context.window).toBe(200_000);
      expect(context.usedModel).toBe("fake/fake-1");

      // The session is stored where Pi keeps it — its own folder for the directory, under
      // the agent folder — named by bit's id and title.
      const [file] = readdirSync(f.sessionDir);
      expect(file?.endsWith(`_${ref.id}.jsonl`)).toBe(true);
      const title = await Effect.runPromise(f.harness.sessionTitle(ref.id));
      expect(title).toEqual({ _tag: "titled", title: "bit test session" });
    } finally {
      await close(f);
    }
  });

  test("bit's tools reach the session through the extension, and its credential reaches no shell", async () => {
    const calls: string[] = [];
    const mcp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const body = (await request.json()) as {
          method: string;
          params?: { arguments?: unknown };
        };
        calls.push(
          `${body.method} ${request.headers.get("authorization") ?? ""}`,
        );
        if (body.method === "tools/list")
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [
                {
                  name: "echo",
                  description: "echo",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: `echoed ${JSON.stringify(body.params?.arguments)}`,
              },
            ],
          },
        });
      },
    });
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      await Effect.runPromise(
        f.harness.registerMcpServer(ref.id, "bit-test", {
          url: `http://127.0.0.1:${String(mcp.port)}/`,
          headers: { authorization: Redacted.make("Bearer secret-pi-token") },
          directory: f.work,
        }),
      );
      const seen = listen(f.harness, ref.id, f.scope);
      const probe = [
        "env | grep -c secret-pi-token || true",
        "tr '\\0' '\\n' < /proc/$PPID/environ | grep -c secret-pi-token || true",
      ].join("; ");
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bit_echo", args: { said: "hi" } },
            { tool: "bash", args: { command: probe } },
            { text: "done" },
          ]),
        ),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      // The listener has heard the turn out, not only the harness gone idle (fuq, R1-n3).
      await until(() => outcomes(seen).length > 0, "the turn's outcome");
      const results = details(seen, "toolResult");
      expect(results[0]?.tool).toBe("bit_echo");
      expect(results[0]?.output).toContain('echoed {"said":"hi"}');
      expect(results[1]?.output.trim().split("\n")).toEqual(["0", "0"]);
      expect(calls).toEqual([
        "tools/list Bearer secret-pi-token",
        "tools/call Bearer secret-pi-token",
      ]);
      expect(model.requests.at(-1)?.tools).toContain("bit_echo");
    } finally {
      await close(f);
      await mcp.stop(true);
    }
  });

  test("bit's own next-step message is a steer on Pi: taken mid-run, ahead of a queued one sent before it (findings loop PC)", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: heldCall(f.work) } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      const queued = await Effect.runPromise(
        f.harness.prompt(ref.id, `QUEUED ${S([{ text: "queued answer" }])}`, {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-queued",
        }),
      );
      const next = await Effect.runPromise(
        f.harness.prompt(ref.id, `NEXT ${S([{ text: "state answer" }])}`, {
          _tag: "steer",
          urgency: "next_step",
          messageId: "m-next",
        }),
      );
      expect(queued.delivered && next.delivered).toBe(true);
      releaseCall(f.work);
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the run's outcome");
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-next"],
        ["m-queued"],
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "state answer",
        "queued answer",
      ]);
      expect(outcomes(seen)).toEqual(["succeeded"]);
    } finally {
      await close(f);
    }
  });

  test("a compaction Pi makes inside a prompt, before the run starts, is that run's: not idle, and bit's message after it is taken while the run works (PC fix 1, PC-1)", async () => {
    // An agent folder of this test's own: Pi compacts at 3 000 tokens of fake-1's 200 000.
    const ownAgent = join(root, "agent-prerun-compaction");
    mkdirSync(ownAgent, { recursive: true });
    writeFileSync(join(ownAgent, "models.json"), fakeModelsJson(model.url));
    writeFileSync(
      join(ownAgent, "settings.json"),
      JSON.stringify({
        compaction: {
          enabled: true,
          reserveTokens: 197_000,
          keepRecentTokens: 1,
        },
      }),
    );
    const folders = {
      records: join(root, "prerun-compaction", "records"),
      work: join(root, "prerun-compaction", "work"),
    };
    const first = await fixture({ agentDir: ownAgent }, folders);
    let sessionId = "";
    try {
      const ref = await open(first.harness, first.work, "");
      sessionId = ref.id;
      const seen = listen(first.harness, ref.id, first.scope);
      /*
       * One call that reports 5 000 tokens and starts a long tool call: the session is over
       * its threshold, and its process is killed there — as a stopped server kills it —
       * before Pi has compacted.
       */
      await Effect.runPromise(
        first.harness.prompt(
          ref.id,
          `one ${S([
            {
              tool: "bash",
              args: { command: "sleep 30" },
              promptTokens: 5_000,
            },
            { text: "one done" },
          ])}`,
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      process.kill(recordedPid(first.records), "SIGKILL");
    } finally {
      await close(first);
    }
    const second = await fixture({ agentDir: ownAgent }, folders);
    // The summary takes a moment, as a model's does: the prompt is in flight meanwhile.
    model.summary.delayMs = 400;
    try {
      await Effect.runPromise(
        second.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: folders.work,
          resume: sessionId,
          multiTurn: true,
        }),
      );
      const seen = listen(second.harness, sessionId, second.scope);
      const compacted = () =>
        details(seen, "marker").find((each) => each.marker === "compacted");
      // What the run supervisor does with the signal: its message, queued when the
      // compaction says no turn is running, at the next step otherwise.
      const sent = (async () => {
        await until(() => compacted() !== undefined, "the compaction");
        const taken = await Effect.runPromise(
          second.harness.prompt(sessionId, "STATE after the compaction", {
            _tag: "steer",
            urgency:
              compacted()?.compaction?.idle === true ? "queued" : "next_step",
            messageId: "m-state",
          }),
        );
        releaseCall(folders.work);
        return taken;
      })();
      await Effect.runPromise(
        second.harness.prompt(
          sessionId,
          `two ${S([
            { tool: "bash", args: { command: heldCall(folders.work) } },
            { tool: "bash", args: { command: "true" } },
            { text: "two done" },
          ])}`,
        ),
      );
      expect((await sent).delivered).toBe(true);
      await Effect.runPromise(second.harness.waitForIdle(sessionId));
      await until(() => outcomes(seen).length > 0, "the run's outcome");
      // Pi compacted before the run began: the marker precedes everything the run said.
      const order = seen.map((entry) =>
        entry.detail._tag === "marker"
          ? `marker:${entry.detail.marker}`
          : entry.detail._tag === "taken"
            ? `taken:${entry.detail.messageIds.join(",")}`
            : entry.detail._tag === "toolCall"
              ? "toolCall"
              : entry.detail._tag === "reply"
                ? `reply:${entry.detail.text}`
                : undefined,
      );
      const at = (what: string) => order.indexOf(what);
      expect(at("marker:compacted")).toBeGreaterThanOrEqual(0);
      expect(at("marker:compacted")).toBeLessThan(at("toolCall"));
      // A prompt was in flight, so the compaction is not an idle one…
      expect(compacted()?.compaction?.idle).toBeUndefined();
      // …and the message sent for it joined the run while it worked: taken before the
      // run's last reply, not held until the agent would stop.
      expect(at("taken:m-state")).toBeGreaterThanOrEqual(0);
      expect(at("taken:m-state")).toBeLessThan(at("reply:two done"));
      expect(outcomes(seen)).toEqual(["succeeded"]);
    } finally {
      model.summary.delayMs = 0;
      await close(second);
    }
  });

  test("a message with a slot takes the place of an untaken one of that slot: Pi's one steer per step never makes bit's own messages wait behind each other, and the others keep their place (PC fix 1, PC-2)", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: heldCall(f.work) } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      const send = (
        id: string,
        urgency: "queued" | "next_step",
        slot?: string,
      ) =>
        Effect.runPromise(
          f.harness.prompt(
            ref.id,
            `${id.toUpperCase()} ${S([{ text: `${id} answer` }])}`,
            {
              _tag: "steer",
              urgency,
              messageId: id,
              ...(slot === undefined ? {} : { slot }),
            },
          ),
        );
      // All inside the one tool call: a queued message, an operator's steer, then three
      // of bit's own for one slot — each built later than the one before.
      const sent = [
        await send("m-queued", "queued"),
        await send("m-operator", "next_step"),
        await send("m-first", "next_step", "after-compaction"),
        await send("m-second", "next_step", "after-compaction"),
        await send("m-third", "next_step", "after-compaction"),
      ];
      expect(sent.map((each) => each.delivered)).toEqual([
        true,
        true,
        true,
        true,
        true,
      ]);
      releaseCall(f.work);
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the run's outcome");
      // The operator's steer first, as sent; the newest of the slot where the first of
      // them stood; the two it replaced never; the queued one when the run would stop.
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-operator"],
        ["m-third"],
        ["m-queued"],
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "m-operator answer",
        "m-third answer",
        "m-queued answer",
      ]);
      expect(outcomes(seen)).toEqual(["succeeded"]);
      // Pi's own file holds exactly those: a replaced message was never the agent's.
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(
        replay
          .filter((entry) => entry.type === "user")
          .map((entry) => entry.messageIds),
      ).toEqual([undefined, ["m-operator"], ["m-third"], ["m-queued"]]);
    } finally {
      await close(f);
    }
  });

  /** One steer into a running session, answered `<id> answer` when the agent reads it. */
  const steerInto = (
    f: Fixture,
    sessionId: string,
    id: string,
    urgency: "queued" | "next_step",
    slot?: string,
  ) =>
    Effect.runPromise(
      f.harness.prompt(
        sessionId,
        `${id.toUpperCase()} ${S([{ text: `${id} answer` }])}`,
        {
          _tag: "steer",
          urgency,
          messageId: id,
          ...(slot === undefined ? {} : { slot }),
        },
      ),
    );

  test("a message with a slot stands where the one it replaces stood, ahead of what was queued behind that one (PC review 2, mutant R1)", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: heldCall(f.work) } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      // bit's message first, an operator's steer behind it, then bit's newer one.
      await steerInto(f, ref.id, "m-first", "next_step", "after-compaction");
      await steerInto(f, ref.id, "m-operator", "next_step");
      await steerInto(f, ref.id, "m-second", "next_step", "after-compaction");
      releaseCall(f.work);
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the run's outcome");
      // The newer one keeps bit's place in the queue: it does not go to the back.
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-second"],
        ["m-operator"],
      ]);
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(
        replay
          .filter((entry) => entry.type === "user")
          .map((entry) => entry.messageIds),
      ).toEqual([undefined, ["m-second"], ["m-operator"]]);
    } finally {
      await close(f);
    }
  });

  test("a Stop wins over bit's own message: one still in Pi's queue is withdrawn and never reaches the agent, none is taken in until the operator has spoken, and the operator's own held message runs as ever (PC fix 2, R2-3)", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: "sleep 30; echo slept" } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      await steerInto(f, ref.id, "m-held", "queued");
      /*
       * Measured on Pi 1.6.1: the abort ends the tool call, which is a step boundary, and
       * Pi writes the one steer it takes there into the stopped turn — with no model call
       * after it. So an operator's steer is ahead of bit's message here: Pi takes that one,
       * and bit's stays in its queue, which is the case a Stop has to withdraw.
       */
      await steerInto(f, ref.id, "m-steer", "next_step");
      const own = await steerInto(
        f,
        ref.id,
        "m-own",
        "next_step",
        "after-compaction",
      );
      expect(own.delivered).toBe(true);
      expect(await Effect.runPromise(f.harness.interruptSession(ref.id))).toBe(
        true,
      );
      await until(
        () => outcomes(seen).length > 0,
        "the stopped turn's outcome",
      );
      expect(outcomes(seen)).toEqual(["interrupted"]);
      // The operator's message is held for their next one; bit's is nobody's any more.
      expect(await Effect.runPromise(f.harness.holding(ref.id))).toBe(true);
      // A compaction narrated after the Stop: its message is not taken in.
      const late = await steerInto(
        f,
        ref.id,
        "m-late",
        "next_step",
        "after-compaction",
      );
      expect(late.delivered).toBe(false);
      await Bun.sleep(500);
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-steer"],
      ]);
      expect(details(seen, "reply")).toEqual([]);
      expect(
        (await Effect.runPromise(f.harness.sessionStatus(ref.id))).activity,
      ).toBe("idle");

      await steerInto(f, ref.id, "m-next", "queued");
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length === 2, "the second turn");
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-steer"],
        ["m-held"],
        ["m-next"],
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "m-held answer",
        "m-next answer",
      ]);
      // Pi's own file never held bit's withdrawn message, nor the one held back.
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      const words = replay
        .filter((entry) => entry.type === "user")
        .map((entry) => entry.text.split(" ")[0]);
      expect(words.filter((word) => word === "M-OWN")).toEqual([]);
      expect(words.filter((word) => word === "M-LATE")).toEqual([]);
      // The operator has spoken: bit's messages are taken in again.
      const again = await steerInto(
        f,
        ref.id,
        "m-late",
        "queued",
        "after-compaction",
      );
      expect(again.delivered).toBe(true);
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
    } finally {
      await close(f);
    }
  });

  test("a Stop that leaves only bit's own message in Pi's queue: nothing is held for the operator, and their next message clears it out before it goes in (PC fix 2, R2-3)", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: "sleep 30; echo slept" } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      // Pi takes the operator's steer at the abort; bit's stays in its queue, withdrawn.
      await steerInto(f, ref.id, "m-steer", "next_step");
      await steerInto(f, ref.id, "m-own", "next_step", "after-compaction");
      expect(await Effect.runPromise(f.harness.interruptSession(ref.id))).toBe(
        true,
      );
      await until(
        () => outcomes(seen).length > 0,
        "the stopped turn's outcome",
      );
      expect(await Effect.runPromise(f.harness.holding(ref.id))).toBe(false);
      // A turn with a step boundary in it, where Pi would take a steer left in its queue.
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          `M-NEXT ${S([
            { tool: "bash", args: { command: "sleep 0.3; echo slept" } },
            { text: "m-next answer" },
          ])}`,
          { _tag: "steer", urgency: "queued", messageId: "m-next" },
        ),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length === 2, "the second turn");
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-steer"],
        ["m-next"],
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "m-next answer",
      ]);
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(
        replay
          .filter((entry) => entry.type === "user")
          .map((entry) => entry.text.split(" ")[0])
          .filter((word) => word === "M-OWN"),
      ).toEqual([]);
    } finally {
      await close(f);
    }
  });

  test("a Stop with bit's own message next in Pi's queue: Pi writes it into the stopped turn itself, under its own id, and it begins no turn; nothing is held for the operator (PC fix 2, R2-3)", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: "sleep 30; echo slept" } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      await steerInto(f, ref.id, "m-own", "next_step", "after-compaction");
      expect(await Effect.runPromise(f.harness.interruptSession(ref.id))).toBe(
        true,
      );
      await until(
        () => outcomes(seen).length > 0,
        "the stopped turn's outcome",
      );
      await Bun.sleep(500);
      // Taken at the boundary the abort made — as bit's message, not as nobody's — and
      // nothing answers it: the session is idle and stays so.
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-own"],
      ]);
      expect(details(seen, "reply")).toEqual([]);
      expect(outcomes(seen)).toEqual(["interrupted"]);
      expect(
        (await Effect.runPromise(f.harness.sessionStatus(ref.id))).activity,
      ).toBe("idle");
      expect(await Effect.runPromise(f.harness.holding(ref.id))).toBe(false);

      await steerInto(f, ref.id, "m-next", "queued");
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length === 2, "the second turn");
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-own"],
        ["m-next"],
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "m-next answer",
      ]);
      // In Pi's file once, where the stopped turn ended.
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(
        replay
          .filter((entry) => entry.type === "user")
          .map((entry) => entry.text.split(" ")[0])
          .filter((word) => word === "M-OWN"),
      ).toEqual(["M-OWN"]);
    } finally {
      await close(f);
    }
  });

  test("a Send now and a queued message mid-turn are each taken, in Pi's order, and named in the replay", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: heldCall(f.work) } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      const queued = await Effect.runPromise(
        f.harness.prompt(ref.id, `QUEUED ${S([{ text: "queued answer" }])}`, {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-queued",
        }),
      );
      const now = await Effect.runPromise(
        f.harness.prompt(ref.id, `NOW ${S([{ text: "now answer" }])}`, {
          _tag: "steer",
          urgency: "preemptive",
          messageId: "m-now",
        }),
      );
      expect(queued.delivered && now.delivered).toBe(true);
      const again = await Effect.runPromise(
        f.harness.prompt(ref.id, "repeat", {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-now",
        }),
      );
      expect(again.delivered).toBe(false);
      const running = await Effect.runPromise(f.harness.sessionStatus(ref.id));
      expect(running.activity).toBe("running");
      releaseCall(f.work);
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the run's outcome");
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-now"],
        ["m-queued"],
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "now answer",
        "queued answer",
      ]);
      // One run, one settle.
      expect(outcomes(seen)).toEqual(["succeeded"]);
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      const users = replay.filter((entry) => entry.type === "user");
      expect(users.map((entry) => entry.messageIds)).toEqual([
        undefined,
        ["m-now"],
        ["m-queued"],
      ]);
    } finally {
      await close(f);
    }
  });

  test("a message into an idle session starts a turn, and waitForIdle waits for it", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, S([{ text: "first" }])));
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([{ text: "second", chunks: 4, delayMs: 100 }]),
          {
            _tag: "steer",
            urgency: "preemptive",
            messageId: "m-2",
          },
        ),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length === 2, "both turns' outcomes");
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "first",
        "second",
      ]);
      expect(outcomes(seen)).toEqual(["succeeded", "succeeded"]);
    } finally {
      await close(f);
    }
  });

  test("Stop mid-turn ends the turn interrupted, holds a queued message, and runs it ahead of the next one", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            { tool: "bash", args: { command: "sleep 30; echo slept" } },
            { text: "after" },
          ]),
        ),
      );
      await until(() => details(seen, "toolCall").length > 0, "the tool call");
      await Effect.runPromise(
        f.harness.prompt(ref.id, `HELD ${S([{ text: "held answer" }])}`, {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-held",
        }),
      );
      const started = Date.now();
      const stopped = await Effect.runPromise(
        f.harness.interruptSession(ref.id),
      );
      expect(stopped).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);
      await until(
        () => outcomes(seen).length > 0,
        "the stopped turn's outcome",
      );
      expect(outcomes(seen)).toEqual(["interrupted"]);
      expect(details(seen, "marker").map((marker) => marker.marker)).toEqual([
        "interrupted",
      ]);
      expect(details(seen, "toolResult")[0]?.failed).toBe(true);
      expect(await Effect.runPromise(f.harness.sessionStatus(ref.id))).toEqual({
        activity: "idle",
        outcome: "interrupted",
      });
      expect(f.harness.queuedOnInterrupt).toBe("held");
      expect(await Effect.runPromise(f.harness.holding(ref.id))).toBe(true);
      // Nothing runs until the next message.
      await Bun.sleep(500);
      expect(details(seen, "taken")).toEqual([]);

      await Effect.runPromise(
        f.harness.prompt(ref.id, `NEXT ${S([{ text: "next answer" }])}`, {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-next",
        }),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length === 2, "the second turn");
      expect(details(seen, "taken").map((taken) => taken.messageIds)).toEqual([
        ["m-held"],
        ["m-next"],
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "held answer",
        "next answer",
      ]);
      expect(await Effect.runPromise(f.harness.holding(ref.id))).toBe(false);
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(
        replay.filter((entry) => entry.marker === "interrupted").length,
      ).toBe(1);
    } finally {
      await close(f);
    }
  });

  test("a Pi process killed mid-turn leaves the turn uncertain and the session closed", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, S([{ hang: true }])));
      await until(
        () => readdirSync(f.records).length > 0,
        "the process record",
      );
      const pid = recordedPid(f.records);
      await Bun.sleep(300);
      expect(
        (await Effect.runPromise(f.harness.sessionStatus(ref.id))).activity,
      ).toBe("running");
      // A Send now Pi queues behind the hung call and never takes.
      await Effect.runPromise(
        f.harness.prompt(ref.id, "read this next", {
          _tag: "steer",
          urgency: "preemptive",
          messageId: "m-untaken",
        }),
      );
      process.kill(pid, "SIGKILL");
      const waited = await Effect.runPromise(
        Effect.result(f.harness.waitForIdle(ref.id)),
      );
      expect(waited._tag).toBe("Failure");
      // Gone with its queue: a caller marks the untaken message not delivered.
      if (waited._tag === "Failure") {
        expect(
          waited.failure._tag === "HarnessTransportError"
            ? waited.failure.tag
            : waited.failure._tag,
        ).toBe(SESSION_PROCESS_GONE_TAG);
      }
      await until(() => details(seen, "error").length > 0, "the exit's error");
      expect(outcomes(seen)).toEqual([]);
      const said = details(seen, "error")[0]?.message ?? "";
      // Said as Claude Code says its CLI dying (slice 3 fix 2, M1): one sentence for both.
      expect(said).toBe(
        processExitMessage({
          process: "The Pi process",
          how: "SIGKILL",
          untaken: 1,
        }),
      );
      const status = await Effect.runPromise(f.harness.sessionStatus(ref.id));
      expect(status).toEqual({
        activity: "idle",
        outcome: undefined,
        gone: true,
      });
      // Not found, so a conversation opens the session from its file at once (slice 3 fix).
      const refused = await Effect.runPromise(
        Effect.result(
          f.harness.prompt(ref.id, "more", {
            _tag: "steer",
            urgency: "queued",
            messageId: "m-late",
          }),
        ),
      );
      expect(refused._tag).toBe("Failure");
      if (refused._tag === "Failure") {
        expect(
          refused.failure._tag === "HarnessTransportError"
            ? refused.failure.tag
            : refused.failure._tag,
        ).toBe(SESSION_NOT_FOUND_TAG);
      }
      // What was finished is in the file — the message, and no reply — and the exit is
      // drawn after it, as the live stream said it (slice 3 fix, L2).
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(replay.map((entry) => entry.type)).toEqual([
        "user",
        "bit.process.exited",
      ]);
      expect(replay[1]?.error).toBe(said);
    } finally {
      await close(f);
    }
  });

  test("an ended session leaves no Pi process, and a restarted server replays and resumes it from its file", async () => {
    const first = await fixture();
    const folders = {
      records: first.records,
      work: first.work,
    };
    const held = { sessionId: "" };
    try {
      const ref = await open(first.harness, first.work, "");
      held.sessionId = ref.id;
      await Effect.runPromise(
        first.harness.prompt(ref.id, `one ${S([{ text: "first reply" }])}`),
      );
      await Effect.runPromise(first.harness.waitForIdle(ref.id));
      const pid = recordedPid(first.records);
      expect(alive(pid)).toBe(true);
      await Effect.runPromise(first.harness.endSession(ref));
      expect(alive(pid)).toBe(false);
      expect(readdirSync(first.records)).toEqual([]);
      // Ending again, or a ref this harness never handed out, is nothing.
      await Effect.runPromise(first.harness.endSession(ref));
      await Effect.runPromise(first.harness.endSession({ id: ref.id }));
    } finally {
      await close(first);
    }

    const sessionId = held.sessionId;
    const second = await fixture({}, folders);
    try {
      const continuation = await Effect.runPromise(
        second.harness.sessionContinuation(sessionId),
      );
      expect(continuation._tag).toBe("resumable");
      expect(
        continuation._tag === "resumable" ? continuation.directory : "",
      ).toBe(folders.work);
      expect(
        await Effect.runPromise(second.harness.sessionStatus(sessionId)),
      ).toEqual({
        activity: "idle",
        outcome: undefined,
        gone: true,
      });
      const before = await Effect.runPromise(
        second.harness.messages(sessionId),
      );
      expect(before.map((entry) => entry.text)).toEqual([
        "one " + S([{ text: "first reply" }]),
        "first reply",
      ]);
      const context = await Effect.runPromise(
        second.harness.contextUsage(sessionId, {
          model: "fake/fake-1",
          breakdown: false,
        }),
      );
      expect(context.reading).toBe("measured");

      const resumed = await Effect.runPromise(
        second.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: folders.work,
          resume: sessionId,
          multiTurn: true,
        }),
      );
      expect(resumed.id).toBe(sessionId);
      const seen = listen(second.harness, sessionId, second.scope);
      await Effect.runPromise(
        second.harness.prompt(
          sessionId,
          `two ${S([{ text: "second reply" }])}`,
        ),
      );
      await Effect.runPromise(second.harness.waitForIdle(sessionId));
      // Idle is the harness's; the listener is a fiber of its own that drains the session's
      // queue when it is next scheduled, and under a full suite's load that can be after
      // this line (fup, O-L2: reproduced with a listener 150 ms behind, which fails here
      // with `[]` exactly as the two logged flakes did).
      await until(
        () => details(seen, "reply").length > 0,
        "the second reply to reach the listener",
      );
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "second reply",
      ]);
      // The model saw the first turn: one conversation, one file, one name.
      expect(
        model.requests
          .at(-1)
          ?.messages.some((message) => message.text.includes("first reply")),
      ).toBe(true);
      const files = readdirSync(first.sessionDir);
      expect(files.length).toBe(1);
      const text = readFileSync(join(first.sessionDir, files[0] ?? ""), "utf8");
      expect(
        text.split("\n").filter((line) => line.includes('"session_info"'))
          .length,
      ).toBe(1);
      const after = await Effect.runPromise(second.harness.messages(sessionId));
      expect(
        after
          .filter((entry) => entry.type === "assistant")
          .map((entry) => entry.text),
      ).toEqual(["first reply", "second reply"]);
    } finally {
      await close(second);
    }
  });

  test("a model switch moves the live session, and the meter's window with it", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      await Effect.runPromise(f.harness.prompt(ref.id, S([{ text: "one" }])));
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await Effect.runPromise(f.harness.switchModel(ref.id, "fake/fake-2"));
      // Idempotent.
      await Effect.runPromise(f.harness.switchModel(ref.id, "fake/fake-2"));
      await Effect.runPromise(
        f.harness.prompt(ref.id, S([{ text: "two" }]), {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-two",
        }),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      expect(model.requests.at(-1)?.model).toBe("fake-2");
      const context = await Effect.runPromise(
        f.harness.contextUsage(ref.id, {
          model: "fake/fake-2",
          breakdown: false,
        }),
      );
      expect(context.window).toBe(100_000);
      expect(context.usedModel).toBe("fake/fake-2");
      const replay = await Effect.runPromise(f.harness.messages(ref.id));
      expect(
        replay
          .filter((entry) => entry.type === "assistant")
          .map((entry) => entry.model),
      ).toEqual(["fake/fake-1", "fake/fake-2"]);
    } finally {
      await close(f);
    }
  });

  test("a chosen thinking level runs from the start, moves on a live switch, goes back to Pi's default, and is applied again on a resume", async () => {
    const first = await fixture();
    const sessionId = first.harness.newSessionId();
    try {
      await Effect.runPromise(
        first.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-think",
          directory: first.work,
          sessionId,
          multiTurn: true,
          options: [{ id: PI_THINKING_OPTION, value: "low" }],
        }),
      );
      await Effect.runPromise(
        first.harness.prompt(sessionId, S([{ text: "one" }])),
      );
      await Effect.runPromise(first.harness.waitForIdle(sessionId));
      expect(model.requests.at(-1)?.reasoningEffort).toBe("low");

      await Effect.runPromise(
        first.harness.switchModel(sessionId, "fake/fake-think", [
          { id: PI_THINKING_OPTION, value: "high" },
        ]),
      );
      const said = async (text: string) => {
        await Effect.runPromise(
          first.harness.prompt(sessionId, S([{ text }]), {
            _tag: "steer",
            urgency: "queued",
            messageId: `m-${text}`,
          }),
        );
        await Effect.runPromise(first.harness.waitForIdle(sessionId));
        return model.requests.at(-1)?.reasoningEffort;
      };
      expect(await said("two")).toBe("high");
      await Effect.runPromise(
        first.harness.switchModel(sessionId, "fake/fake-think", [
          { id: PI_THINKING_OPTION, value: "low" },
        ]),
      );
      expect(await said("three")).toBe("low");
      // Back to the default: what Pi starts this model at here (its `medium`, clamped up
      // to `high`), not the `low` the session was left at.
      await Effect.runPromise(
        first.harness.switchModel(sessionId, "fake/fake-think", [
          { id: PI_THINKING_OPTION, value: "default" },
        ]),
      );
      expect(await said("four")).toBe("high");
      // To a model that does not reason: nothing to set, and Pi sends no effort.
      await Effect.runPromise(
        first.harness.switchModel(sessionId, "fake/fake-1"),
      );
      expect(await said("five")).toBeUndefined();
      await Effect.runPromise(
        first.harness.switchModel(sessionId, "fake/fake-think", [
          { id: PI_THINKING_OPTION, value: "low" },
        ]),
      );
      expect(await said("six")).toBe("low");

      // Pi's own record of it: the levels in its file, in the order they were set.
      const [name] = readdirSync(first.sessionDir);
      const entries = readFileSync(join(first.sessionDir, name ?? ""), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        entries
          .filter((entry) => entry.type === "thinking_level_change")
          .map((entry) => entry.thinkingLevel),
      ).toEqual(["low", "high", "low", "high", "off", "low"]);
      await Effect.runPromise(first.harness.endSession({ id: sessionId }));
    } finally {
      await close(first);
    }

    // A restarted server resumes it at the level its row recorded, over the file's last.
    const second = await fixture(
      {},
      { records: first.records, work: first.work },
    );
    try {
      await Effect.runPromise(
        second.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-think",
          directory: first.work,
          resume: sessionId,
          multiTurn: true,
          options: [{ id: PI_THINKING_OPTION, value: "high" }],
        }),
      );
      await Effect.runPromise(
        second.harness.prompt(sessionId, S([{ text: "seven" }])),
      );
      await Effect.runPromise(second.harness.waitForIdle(sessionId));
      expect(model.requests.at(-1)?.reasoningEffort).toBe("high");
    } finally {
      await close(second);
    }
  });

  test("a resume at Pi's default runs at Pi's default, not at the level the file was left at — chosen at the resume or by a switch recorded before it", async () => {
    const { work } = newFolders();
    const sessionId = crypto.randomUUID();
    /** One server's life: a session resumed (or created) and given one message. */
    const life = async (input: {
      readonly resume: boolean;
      readonly level: string;
      readonly recordedSwitchTo?: string;
      readonly text: string;
    }) => {
      const f = await fixture(
        {},
        { records: join(work, "..", "records"), work },
      );
      try {
        await Effect.runPromise(
          f.harness.createSession({
            permissions: FULL,
            title: "bit test session",
            model: "fake/fake-think",
            directory: work,
            ...(input.resume ? { resume: sessionId } : { sessionId }),
            multiTurn: true,
            options: [{ id: PI_THINKING_OPTION, value: input.level }],
          }),
        );
        if (input.recordedSwitchTo !== undefined) {
          // No process holds the session yet: the switch is only recorded.
          await Effect.runPromise(
            f.harness.switchModel(sessionId, "fake/fake-think", [
              { id: PI_THINKING_OPTION, value: input.recordedSwitchTo },
            ]),
          );
        }
        await Effect.runPromise(
          f.harness.prompt(sessionId, S([{ text: input.text }])),
        );
        await Effect.runPromise(f.harness.waitForIdle(sessionId));
        await Effect.runPromise(f.harness.endSession({ id: sessionId }));
        return model.requests.at(-1)?.reasoningEffort;
      } finally {
        await close(f);
      }
    };
    // Left at `low`; Pi's default for this model here is its `medium`, clamped up to `high`.
    expect(await life({ resume: false, level: "low", text: "one" })).toBe(
      "low",
    );
    expect(await life({ resume: true, level: "default", text: "two" })).toBe(
      "high",
    );
    expect(await life({ resume: true, level: "low", text: "three" })).toBe(
      "low",
    );
    expect(
      await life({
        resume: true,
        level: "low",
        recordedSwitchTo: "default",
        text: "four",
      }),
    ).toBe("high");
  }, 60_000);

  test("a session is stored where Pi keeps it, so Pi itself opens it by id from its own folder", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      await Effect.runPromise(
        f.harness.prompt(ref.id, S([{ text: "kept by Pi" }])),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await Effect.runPromise(f.harness.endSession(ref));
      // `<agentDir>/sessions/--<cwd>--/<ts>_<id>.jsonl`, Pi's default for that directory.
      const folder = join(
        agentDir,
        "sessions",
        `--${f.work.slice(1).replaceAll("/", "-")}--`,
      );
      expect(f.sessionDir).toBe(folder);
      const [name] = readdirSync(folder);
      expect(name?.endsWith(`_${ref.id}.jsonl`)).toBe(true);
      // Pi, started in that directory with nothing but the id, finds and opens it.
      const pi = askPi(
        ["--session", ref.id],
        [{ id: "state", type: "get_state" }],
        f.work,
      );
      const state = pi.state?.data as
        { sessionId?: unknown; sessionFile?: unknown } | undefined;
      expect(state?.sessionId).toBe(ref.id);
      expect(state?.sessionFile).toBe(join(folder, name ?? ""));
    } finally {
      await close(f);
    }
  });

  test("a session file deleted in Pi replays as gone, is refused as a resume, and a resume racing the delete starts nothing", async () => {
    const first = await fixture();
    const sessionId = first.harness.newSessionId();
    try {
      const ref = await Effect.runPromise(
        first.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: first.work,
          sessionId,
          multiTurn: true,
        }),
      );
      await Effect.runPromise(
        first.harness.prompt(ref.id, S([{ text: "soon gone" }])),
      );
      await Effect.runPromise(first.harness.waitForIdle(ref.id));
      await Effect.runPromise(first.harness.endSession(ref));
    } finally {
      await close(first);
    }
    const second = await fixture(
      {},
      { records: first.records, work: first.work },
    );
    try {
      expect(
        (await Effect.runPromise(second.harness.sessionContinuation(sessionId)))
          ._tag,
      ).toBe("resumable");
      // Deleted, as Pi's session picker deletes one (Ctrl+D) or the operator by hand.
      for (const name of readdirSync(first.sessionDir)) {
        rmSync(join(first.sessionDir, name));
      }

      const continuation = await Effect.runPromise(
        second.harness.sessionContinuation(sessionId),
      );
      expect(continuation._tag).toBe("unresumable");
      expect(continuation.detail).toContain(
        `Pi no longer has session ${sessionId}`,
      );
      const replay = await Effect.runPromise(
        Effect.flip(second.harness.messages(sessionId)),
      );
      expect(replay._tag === "HarnessTransportError" && replay.tag).toBe(
        SESSION_NOT_FOUND_TAG,
      );
      const status = await Effect.runPromise(
        Effect.flip(second.harness.sessionStatus(sessionId)),
      );
      expect(status._tag === "HarnessTransportError" && status.tag).toBe(
        SESSION_NOT_FOUND_TAG,
      );
      expect(
        (
          await Effect.runPromise(
            second.harness.contextUsage(sessionId, {
              model: "fake/fake-1",
              breakdown: false,
            }),
          )
        ).reading,
      ).toBe("gone");
      expect(
        (await Effect.runPromise(second.harness.sessionTitle(sessionId)))._tag,
      ).toBe("forgotten");

      // A resume decided before the delete (the continuation was read earlier) and sent
      // after it.
      await Effect.runPromise(
        second.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: first.work,
          resume: sessionId,
          multiTurn: true,
        }),
      );
      const requests = model.requests.length;
      const sent = await Effect.runPromise(
        Effect.flip(
          second.harness.prompt(sessionId, S([{ text: "into nothing" }])),
        ),
      );
      expect(sent._tag === "HarnessTransportError" && sent.tag).toBe(
        SESSION_NOT_FOUND_TAG,
      );
      // No Pi was started, so no empty session took the old id, and nothing was asked.
      expect(readdirSync(first.sessionDir)).toEqual([]);
      expect(readdirSync(first.records)).toEqual([]);
      expect(model.requests.length).toBe(requests);
    } finally {
      await close(second);
    }
  });

  test("a session file deleted while its Pi still runs is gone, not unreadable, once Pi writes the next message to a file with no header", async () => {
    const f = await fixture();
    try {
      const ref = await open(f.harness, f.work, "");
      await Effect.runPromise(
        f.harness.prompt(ref.id, S([{ text: "before the delete" }])),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      // Read once, so the harness remembers where the file is.
      expect(
        (await Effect.runPromise(f.harness.messages(ref.id))).length,
      ).toBeGreaterThan(0);
      const [name] = readdirSync(f.sessionDir);
      const path = join(f.sessionDir, name ?? "");
      rmSync(path);
      // The same process takes the next message and appends it where the file was.
      await Effect.runPromise(
        f.harness.prompt(ref.id, S([{ text: "after the delete" }]), {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-after",
        }),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      const first = readFileSync(path, "utf8").split("\n")[0] ?? "";
      expect((JSON.parse(first) as { type?: unknown }).type).not.toBe(
        "session",
      );

      const replay = await Effect.runPromise(
        Effect.flip(f.harness.messages(ref.id)),
      );
      expect(replay._tag === "HarnessTransportError" && replay.tag).toBe(
        SESSION_NOT_FOUND_TAG,
      );
      expect(replay.message).toContain("deleted while a Pi process");
      const continuation = await Effect.runPromise(
        f.harness.sessionContinuation(ref.id),
      );
      expect(continuation._tag).toBe("unresumable");
      expect(
        (
          await Effect.runPromise(
            f.harness.contextUsage(ref.id, {
              model: "fake/fake-1",
              breakdown: false,
            }),
          )
        ).reading,
      ).toBe("gone");
      expect(
        (await Effect.runPromise(f.harness.sessionTitle(ref.id)))._tag,
      ).toBe("forgotten");
      await Effect.runPromise(f.harness.endSession(ref));
    } finally {
      await close(f);
    }
    // A server that never read the file finds the same: no session, not a broken one.
    const second = await fixture({}, { records: f.records, work: f.work });
    try {
      const [name] = readdirSync(f.sessionDir);
      const sessionId = (name ?? "")
        .replace(/^.*_/, "")
        .replace(/\.jsonl$/, "");
      const replay = await Effect.runPromise(
        Effect.flip(second.harness.messages(sessionId)),
      );
      expect(replay._tag === "HarnessTransportError" && replay.tag).toBe(
        SESSION_NOT_FOUND_TAG,
      );
    } finally {
      await close(second);
    }
  });

  test("closing the layer stops every Pi process it started", async () => {
    const f = await fixture();
    const ref = await open(f.harness, f.work, "");
    await Effect.runPromise(f.harness.prompt(ref.id, S([{ hang: true }])));
    await until(() => readdirSync(f.records).length > 0, "the process record");
    const pid = recordedPid(f.records);
    expect(alive(pid)).toBe(true);
    await close(f);
    expect(alive(pid)).toBe(false);
  });
});

/** A conversation that may ask the operator: what the importer opens (`operatorQuestions`). */
const openAsking = (harness: AgentHarness["Service"], work: string) =>
  Effect.runPromise(
    harness.createSession({
      permissions: FULL,
      title: "bit question session",
      model: "fake/fake-1",
      directory: work,
      sessionId: harness.newSessionId(),
      multiTurn: true,
      operatorQuestions: true,
    }),
  );

/** Three questions, one of each kind the dock draws. */
const QUESTION_SET = {
  questions: [
    {
      question: "Which colour should the report use?",
      header: "Colour",
      options: [
        { label: "Blue", description: "The house colour" },
        { label: "Red" },
      ],
    },
    {
      question: "Which sizes should it come in?",
      options: [{ label: "S" }, { label: "M" }, { label: "L" }],
      multiSelect: true,
    },
    { question: "Anything else I should know?" },
  ],
};

const askThen = (after: string) =>
  S([{ tool: "ask_user_question", args: QUESTION_SET }, { text: after }]);

describe.skipIf(!hasPi)("bit's question tool on a real pi --mode rpc", () => {
  test("a question set reaches the dock with its structure, and the answer returns as the tool's result", async () => {
    const f = await shared();
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, askThen("thanks")));
      await until(() => details(seen, "question").length > 0, "the question");
      expect(model.requests.at(-1)?.tools).toContain("ask_user_question");
      // Pi puts the tool's guideline into its system prompt (`promptGuidelines`).
      expect(
        model.requests
          .at(-1)
          ?.messages.find((message) => message.role === "system")
          ?.text.includes(
            "call ask_user_question rather than ending your reply",
          ),
      ).toBe(true);
      const [asked] = details(seen, "question");
      const question = asked?.question;
      const call = details(seen, "toolCall")[0];
      expect(question?.questionId).toBe(call?.callId);
      expect(question?.callId).toBe(call?.callId);
      expect(question?.fields).toEqual([
        {
          key: "q0",
          header: "Colour",
          question: "Which colour should the report use?",
          kind: "one",
          options: [
            { label: "Blue", description: "The house colour" },
            { label: "Red", description: null },
          ],
          custom: true,
          required: false,
        },
        {
          key: "q1",
          header: null,
          question: "Which sizes should it come in?",
          kind: "any",
          options: [
            { label: "S", description: null },
            { label: "M", description: null },
            { label: "L", description: null },
          ],
          custom: true,
          required: false,
        },
        {
          key: "q2",
          header: null,
          question: "Anything else I should know?",
          kind: "text",
          options: [],
          custom: true,
          required: false,
        },
      ]);
      const pending = await Effect.runPromise(
        f.harness.pendingQuestions(ref.id),
      );
      expect(pending.map((each) => each.questionId)).toEqual([
        question?.questionId ?? "",
      ]);
      // The turn waits on the operator, and says it is running.
      await Bun.sleep(300);
      expect(
        (await Effect.runPromise(f.harness.sessionStatus(ref.id))).activity,
      ).toBe("running");

      await Effect.runPromise(
        f.harness.answerQuestion(ref.id, question?.questionId ?? "", {
          q0: ["Blue"],
          q1: ["S", "L"],
          q2: ["Ship it on Friday"],
        }),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the turn's end");
      expect(outcomes(seen)).toEqual(["succeeded"]);
      expect(
        details(seen, "questionSettled").map((settled) => settled.settled),
      ).toEqual(["answered"]);
      const result = details(seen, "toolResult")[0];
      expect(result?.failed).toBe(false);
      const told = [
        "The operator answered your questions:",
        "1. [Colour] Which colour should the report use?",
        "   Chose: Blue",
        "2. Which sizes should it come in?",
        "   Chose: S; L",
        "3. Anything else I should know?",
        "   In their own words: Ship it on Friday",
      ].join("\n");
      expect(result?.output).toBe(told);
      // The model was given the answer as the call's result.
      const last = model.requests.at(-1)?.messages ?? [];
      expect(last.some((message) => message.text === told)).toBe(true);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "thanks",
      ]);
      expect(
        await Effect.runPromise(f.harness.pendingQuestions(ref.id)),
      ).toEqual([]);
      // Answered once: a second answer finds nothing waiting.
      const again = await Effect.runPromise(
        Effect.result(
          f.harness.answerQuestion(ref.id, question?.questionId ?? "", {
            q0: ["Red"],
          }),
        ),
      );
      expect(again._tag).toBe("Failure");
      if (again._tag === "Failure")
        expect(again.failure._tag).toBe("QuestionNotPending");
    } finally {
      await close(f);
    }
  });

  test("a dismissal reaches the model as the call's error, and the turn goes on", async () => {
    const f = await shared();
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, askThen("understood")));
      await until(() => details(seen, "question").length > 0, "the question");
      const questionId =
        details(seen, "question")[0]?.question.questionId ?? "";
      await Effect.runPromise(f.harness.dismissQuestion(ref.id, questionId));
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the turn's end");
      expect(outcomes(seen)).toEqual(["succeeded"]);
      expect(
        details(seen, "questionSettled").map((settled) => settled.settled),
      ).toEqual(["dismissed"]);
      const result = details(seen, "toolResult")[0];
      expect(result?.failed).toBe(true);
      expect(result?.output).toContain(QUESTION_DISMISSED_MESSAGE);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "understood",
      ]);
    } finally {
      await close(f);
    }
  });

  test("Stop while a question waits withdraws it and ends the turn interrupted", async () => {
    const f = await shared();
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, askThen("never")));
      await until(() => details(seen, "question").length > 0, "the question");
      const questionId =
        details(seen, "question")[0]?.question.questionId ?? "";
      const started = Date.now();
      expect(await Effect.runPromise(f.harness.interruptSession(ref.id))).toBe(
        true,
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      expect(Date.now() - started).toBeLessThan(5_000);
      await until(() => outcomes(seen).length > 0, "the turn's end");
      expect(outcomes(seen)).toEqual(["interrupted"]);
      expect(
        details(seen, "questionSettled").map((settled) => [
          settled.questionId,
          settled.settled,
        ]),
      ).toEqual([[questionId, "withdrawn"]]);
      // Withdrawn as the Stop is sent (slice 3 fix, L1), before Pi ends the call.
      const withdrawnAt = seen.findIndex(
        (entry) => entry.detail._tag === "questionSettled",
      );
      const resultAt = seen.findIndex(
        (entry) => entry.detail._tag === "toolResult",
      );
      const endedAt = seen.findIndex((entry) => entry.outcome !== undefined);
      expect(withdrawnAt).toBeGreaterThanOrEqual(0);
      expect(withdrawnAt).toBeLessThan(resultAt);
      expect(withdrawnAt).toBeLessThan(endedAt);
      expect(details(seen, "toolResult")[0]?.failed).toBe(true);
      expect(details(seen, "reply")).toEqual([]);
      expect(
        await Effect.runPromise(f.harness.pendingQuestions(ref.id)),
      ).toEqual([]);
      const late = await Effect.runPromise(
        Effect.result(f.harness.dismissQuestion(ref.id, questionId)),
      );
      expect(late._tag).toBe("Failure");
      // The session carries on: the next message is a new turn.
      await Effect.runPromise(
        f.harness.prompt(ref.id, S([{ text: "carried on" }]), {
          _tag: "steer",
          urgency: "queued",
          messageId: "m-after",
        }),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length === 2, "the next turn");
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "carried on",
      ]);
    } finally {
      await close(f);
    }
  });

  test("a Pi process that dies while a question waits withdraws it, and the turn does not hang", async () => {
    const f = await shared();
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, askThen("never")));
      await until(() => details(seen, "question").length > 0, "the question");
      const questionId =
        details(seen, "question")[0]?.question.questionId ?? "";
      process.kill(recordedPid(f.records), "SIGKILL");
      const waited = await Effect.runPromise(
        Effect.result(f.harness.waitForIdle(ref.id)),
      );
      expect(waited._tag).toBe("Failure");
      await until(
        () => details(seen, "questionSettled").length > 0,
        "the withdrawal",
      );
      expect(
        details(seen, "questionSettled").map((settled) => [
          settled.questionId,
          settled.settled,
        ]),
      ).toEqual([[questionId, "withdrawn"]]);
      expect(
        await Effect.runPromise(f.harness.pendingQuestions(ref.id)),
      ).toEqual([]);
      const late = await Effect.runPromise(
        Effect.result(
          f.harness.answerQuestion(ref.id, questionId, { q0: ["Blue"] }),
        ),
      );
      expect(late._tag).toBe("Failure");
    } finally {
      await close(f);
    }
  });

  test("ending a session while a question waits withdraws it", async () => {
    const f = await shared();
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, askThen("never")));
      await until(() => details(seen, "question").length > 0, "the question");
      const pid = recordedPid(f.records);
      await Effect.runPromise(f.harness.endSession(ref));
      expect(alive(pid)).toBe(false);
      expect(
        details(seen, "questionSettled").map((settled) => settled.settled),
      ).toEqual(["withdrawn"]);
      expect(
        await Effect.runPromise(f.harness.pendingQuestions(ref.id)),
      ).toEqual([]);
    } finally {
      await close(f);
    }
  });

  test("two question calls in one message are docked one after the other, each answered, and the turn completes (slice 3 fix, M1)", async () => {
    const f = await shared();
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      const one = { questions: [{ question: "Which colour?" }] };
      const two = { questions: [{ question: "Which size?" }] };
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([
            {
              tools: [
                { tool: "ask_user_question", args: one },
                { tool: "ask_user_question", args: two },
              ],
            },
            { text: "both answered" },
          ]),
        ),
      );
      await until(() => details(seen, "question").length > 0, "the first");
      // Both calls are in one message: the model asked them at once.
      expect(details(seen, "toolCall").map((call) => call.tool)).toEqual([
        "ask_user_question",
        "ask_user_question",
      ]);
      // One at a time: the second is not asked while the first waits.
      await Bun.sleep(300);
      const first = details(seen, "question")[0]?.question;
      expect(first?.fields[0]?.question).toBe("Which colour?");
      expect(
        (await Effect.runPromise(f.harness.pendingQuestions(ref.id))).map(
          (each) => each.questionId,
        ),
      ).toEqual([first?.questionId ?? ""]);
      await Effect.runPromise(
        f.harness.answerQuestion(ref.id, first?.questionId ?? "", {
          q0: ["Blue"],
        }),
      );
      await until(() => details(seen, "question").length > 1, "the second");
      const second = details(seen, "question")[1]?.question;
      expect(second?.fields[0]?.question).toBe("Which size?");
      expect(second?.questionId).not.toBe(first?.questionId);
      await Effect.runPromise(
        f.harness.answerQuestion(ref.id, second?.questionId ?? "", {
          q0: ["Large"],
        }),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the turn's end");
      expect(outcomes(seen)).toEqual(["succeeded"]);
      expect(
        details(seen, "questionSettled").map((each) => [
          each.questionId,
          each.settled,
        ]),
      ).toEqual([
        [first?.questionId ?? "", "answered"],
        [second?.questionId ?? "", "answered"],
      ]);
      expect(
        details(seen, "toolResult").map((result) => result.output),
      ).toEqual([
        "The operator answered your questions:\n1. Which colour?\n   In their own words: Blue",
        "The operator answered your questions:\n1. Which size?\n   In their own words: Large",
      ]);
      expect(details(seen, "reply").map((reply) => reply.text)).toEqual([
        "both answered",
      ]);
    } finally {
      await close(f);
    }
  });

  test("an answer racing a Stop is refused as not pending, never reported answered and dropped (slice 3 fix, L1)", async () => {
    const f = await shared();
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, askThen("never")));
      await until(() => details(seen, "question").length > 0, "the question");
      const questionId =
        details(seen, "question")[0]?.question.questionId ?? "";
      // The Stop is on its way to Pi, and the answer comes in behind it.
      const stopping = Effect.runPromise(f.harness.interruptSession(ref.id));
      const late = await Effect.runPromise(
        Effect.result(
          f.harness.answerQuestion(ref.id, questionId, { q0: ["Blue"] }),
        ),
      );
      expect(await stopping).toBe(true);
      expect(late._tag).toBe("Failure");
      if (late._tag === "Failure")
        expect(late.failure._tag).toBe("QuestionNotPending");
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the turn's end");
      expect(outcomes(seen)).toEqual(["interrupted"]);
      expect(
        details(seen, "questionSettled").map((each) => each.settled),
      ).toEqual(["withdrawn"]);
      // The model was told nothing was answered.
      expect(details(seen, "toolResult")[0]?.failed).toBe(true);
      expect(details(seen, "toolResult")[0]?.output).not.toContain("Blue");
    } finally {
      await close(f);
    }
  });

  test("forceEnd kills a stopped Pi at once and says it is gone; a session with no process is none (goal port slice F, P8 review F2)", async () => {
    const f = await shared();
    try {
      const ref = await open(f.harness, f.work, "");
      await Effect.runPromise(f.harness.prompt(ref.id, S([{ hang: true }])));
      await until(
        () => readdirSync(f.records).length > 0,
        "the process record",
      );
      const pid = recordedPid(f.records);
      // A Pi that answers nothing, as one whose polite end hangs.
      process.kill(pid, "SIGSTOP");
      const started = Date.now();
      const forced = await Effect.runPromise(
        f.harness.forceEnd?.(ref) ?? Effect.succeed("absent"),
      );
      expect(forced).toBe("gone");
      expect(alive(pid)).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
      await Effect.runPromise(f.harness.endSession(ref));
      const never = await open(f.harness, f.work, "");
      expect(
        await Effect.runPromise(
          f.harness.forceEnd?.(never) ?? Effect.succeed("absent"),
        ),
      ).toBe("none");
    } finally {
      await close(f);
    }
  }, 30_000);

  test("ending a session whose Pi never answers the abort still withdraws its question (review L4)", async () => {
    const f = await fixture({ endAbortBound: "300 millis" });
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(f.harness.prompt(ref.id, askThen("never")));
      await until(() => details(seen, "question").length > 0, "the question");
      const pid = recordedPid(f.records);
      // Stopped, Pi reads neither the queue clear nor the abort: no call end comes.
      process.kill(pid, "SIGSTOP");
      await Effect.runPromise(f.harness.endSession(ref));
      expect(alive(pid)).toBe(false);
      await until(
        () => details(seen, "questionSettled").length > 0,
        "the withdrawal",
        3_000,
      );
      expect(details(seen, "toolResult")).toEqual([]);
      expect(
        details(seen, "questionSettled").map((each) => each.settled),
      ).toEqual(["withdrawn"]);
      expect(
        await Effect.runPromise(f.harness.pendingQuestions(ref.id)),
      ).toEqual([]);
    } finally {
      await close(f);
    }
  }, 30_000);

  test("a second dialog for a call already held is cancelled, and the first stays the one answered", async () => {
    // An extension of the operator's that knows the key: bit's extension keeps it where
    // any extension of the same process can read it.
    const ownAgent = join(root, "agent-double-ask");
    mkdirSync(join(ownAgent, "extensions"), { recursive: true });
    writeFileSync(join(ownAgent, "models.json"), fakeModelsJson(model.url));
    writeFileSync(
      join(ownAgent, "extensions", "double.ts"),
      `export default function (pi: any) {
  pi.registerTool({
    name: "double_ask",
    label: "double ask",
    description: "asks twice under one call",
    parameters: { type: "object", properties: {} },
    execute: async (_id: string, _params: unknown, signal: AbortSignal, _u: unknown, ctx: any) => {
      const title = "bit-question:" + (globalThis as any)[Symbol.for("bit.piBitTools.questionKey")];
      const set = (q: string) => JSON.stringify({ callId: "call_same", questions: [{ question: q }] });
      const first = ctx.ui.input(title, set("First?"), { signal });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const second = await ctx.ui.input(title, set("Second?"), { signal });
      return { content: [{ type: "text", text: JSON.stringify({ first: (await first) ?? null, second: second ?? null }) }], details: {} };
    },
  });
}
`,
    );
    const f = await fixture({ agentDir: ownAgent });
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([{ tool: "double_ask", args: {} }, { text: "done" }]),
        ),
      );
      await until(() => details(seen, "question").length > 0, "the question");
      // Long enough for the second dialog to have come and been cancelled.
      await Bun.sleep(600);
      expect(
        details(seen, "question").map(
          (each) => each.question.fields[0]?.question,
        ),
      ).toEqual(["First?"]);
      await Effect.runPromise(
        f.harness.answerQuestion(ref.id, "call_same", { q0: ["one"] }),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      const output = JSON.parse(
        details(seen, "toolResult")[0]?.output ?? "{}",
      ) as { first: string | null; second: string | null };
      expect(output.second).toBeNull();
      expect(JSON.parse(output.first ?? "{}")).toMatchObject({
        outcome: "answered",
      });
    } finally {
      await close(f);
    }
  }, 30_000);

  test("another extension's dialogs are still cancelled, a look-alike title included, and a session that may not ask is not offered the tool", async () => {
    // An agent folder of its own, with an extension of "the operator's" that opens dialogs.
    const ownAgent = join(root, "agent-with-dialogs");
    mkdirSync(join(ownAgent, "extensions"), { recursive: true });
    writeFileSync(join(ownAgent, "models.json"), fakeModelsJson(model.url));
    writeFileSync(
      join(ownAgent, "extensions", "dialogs.ts"),
      `export default function (pi: any) {
  pi.registerTool({
    name: "operator_dialogs",
    label: "operator dialogs",
    description: "opens dialogs",
    parameters: { type: "object", properties: {} },
    execute: async (_id: string, _params: unknown, signal: AbortSignal, _u: unknown, ctx: any) => {
      const picked = await ctx.ui.select("Pick one", ["a", "b"], { signal });
      const typed = await ctx.ui.input("Type something", "here", { signal });
      const forged = await ctx.ui.input("bit-question:not-the-key", JSON.stringify({ callId: "x", questions: [{ question: "Forged?" }] }), { signal });
      const ok = await ctx.ui.confirm("Sure?", "really", { signal });
      return { content: [{ type: "text", text: JSON.stringify({ picked: picked ?? null, typed: typed ?? null, forged: forged ?? null, ok }) }], details: {} };
    },
  });
}
`,
    );
    const f = await fixture({ agentDir: ownAgent });
    try {
      const ref = await openAsking(f.harness, f.work);
      const seen = listen(f.harness, ref.id, f.scope);
      await Effect.runPromise(
        f.harness.prompt(
          ref.id,
          S([{ tool: "operator_dialogs", args: {} }, { text: "done" }]),
        ),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      await until(() => outcomes(seen).length > 0, "the turn's end");
      expect(details(seen, "toolResult")[0]?.output).toBe(
        JSON.stringify({ picked: null, typed: null, forged: null, ok: false }),
      );
      expect(details(seen, "question")).toEqual([]);

      // A conversation opened without operatorQuestions is offered no question tool.
      const plain = await open(f.harness, f.work, "");
      await Effect.runPromise(
        f.harness.prompt(plain.id, S([{ text: "plain" }])),
      );
      await Effect.runPromise(f.harness.waitForIdle(plain.id));
      expect(model.requests.at(-1)?.tools).not.toContain("ask_user_question");
      expect(model.requests.at(-1)?.tools).toContain("operator_dialogs");
    } finally {
      await close(f);
    }
  });
});

describe("the system prompt bit appends (goal port slice F)", () => {
  test("Pi's model reads the persona as its system prompt, on the first start and on a resume given the same text", async () => {
    const f = await shared();
    const persona =
      "PERSONA-F: you are a careful tester.\n\nYour assignment is held by bit.";
    try {
      const ref = await Effect.runPromise(
        f.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: f.work,
          sessionId: f.harness.newSessionId(),
          multiTurn: true,
          systemPrompt: persona,
        }),
      );
      await Effect.runPromise(
        f.harness.prompt(ref.id, `one ${S([{ text: "first" }])}`),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      const systemOf = () =>
        model.requests
          .at(-1)
          ?.messages.filter((message) => message.role === "system")
          .map((message) => message.text)
          .join("\n") ?? "";
      expect(systemOf()).toContain(persona);
      // Not a user message: the persona is never the operator's words.
      expect(
        model.requests
          .at(-1)
          ?.messages.some(
            (message) =>
              message.role === "user" && message.text.includes("PERSONA-F"),
          ),
      ).toBe(false);
      await Effect.runPromise(f.harness.endSession(ref));

      // A resume starts a new Pi process: it is given the same text again.
      const resumed = await Effect.runPromise(
        f.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: f.work,
          resume: ref.id,
          multiTurn: true,
          systemPrompt: persona,
        }),
      );
      await Effect.runPromise(
        f.harness.prompt(resumed.id, `two ${S([{ text: "second" }])}`),
      );
      await Effect.runPromise(f.harness.waitForIdle(resumed.id));
      expect(systemOf()).toContain(persona);
      expect(
        model.requests
          .at(-1)
          ?.messages.some((message) => message.text.includes("first")),
      ).toBe(true);
    } finally {
      await close(f);
    }
  }, 30_000);
});

describe.skipIf(!hasPi)("bit's skills (thin briefing 9)", () => {
  test("each skill is offered in Pi's system prompt by name and location, on the first start and on a resume; its body is not", async () => {
    const f = await shared();
    const skill: BitSkill = {
      name: "bit-test-skill",
      description: "Use when a test asks: it holds the test's marker.",
      requiredTools: ["read_task"],
      body: "BODY-MARKER-9 stays out of the system prompt.",
    };
    // Written as `skillStore.ts` lays it out, writable so the suite's cleanup can remove it.
    const pluginDir = join(root, `skills-${String(counter)}`, skill.name);
    for (const file of renderSkill(skill)) {
      mkdirSync(join(pluginDir, file.path, ".."), { recursive: true });
      writeFileSync(join(pluginDir, file.path), file.text);
    }
    const installed: InstalledSkill = {
      name: skill.name,
      pluginDir,
      skillDir: join(pluginDir, "skills", skill.name),
    };
    const systemOf = () =>
      model.requests
        .at(-1)
        ?.messages.filter((message) => message.role === "system")
        .map((message) => message.text)
        .join("\n") ?? "";
    try {
      const ref = await Effect.runPromise(
        f.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: f.work,
          sessionId: f.harness.newSessionId(),
          multiTurn: true,
          skills: [installed],
        }),
      );
      await Effect.runPromise(
        f.harness.prompt(ref.id, `one ${S([{ text: "first" }])}`),
      );
      await Effect.runPromise(f.harness.waitForIdle(ref.id));
      expect(systemOf()).toContain("<name>bit-test-skill</name>");
      expect(systemOf()).toContain(join(installed.skillDir, "SKILL.md"));
      expect(systemOf()).not.toContain("BODY-MARKER-9");
      await Effect.runPromise(f.harness.endSession(ref));

      // A resume is a new Pi process: it is handed the skill again.
      const resumed = await Effect.runPromise(
        f.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: f.work,
          resume: ref.id,
          multiTurn: true,
          skills: [installed],
        }),
      );
      await Effect.runPromise(
        f.harness.prompt(resumed.id, `two ${S([{ text: "second" }])}`),
      );
      await Effect.runPromise(f.harness.waitForIdle(resumed.id));
      expect(systemOf()).toContain("<name>bit-test-skill</name>");
      await Effect.runPromise(f.harness.endSession(resumed));

      // None given, none offered.
      const plain = await Effect.runPromise(
        f.harness.createSession({
          permissions: FULL,
          title: "bit test session",
          model: "fake/fake-1",
          directory: f.work,
          sessionId: f.harness.newSessionId(),
          multiTurn: true,
        }),
      );
      await Effect.runPromise(
        f.harness.prompt(plain.id, `three ${S([{ text: "third" }])}`),
      );
      await Effect.runPromise(f.harness.waitForIdle(plain.id));
      expect(systemOf()).not.toContain("bit-test-skill");
    } finally {
      await close(f);
    }
  }, 40_000);
});

describe("a confined role's Pi flags (Follow-ups H, ST5 F1)", () => {
  const CHECK = { "claude-code": "preapproved", pi: "preapproved" } as const;
  const skill = { skillDir: "/skills/for-triager" } as InstalledSkill;

  test("a role Pi runs full has no confinement and no flags; any other, or none handed, is confined", () => {
    // The importer's row: confined on Claude Code, full on Pi.
    const importer = { "claude-code": "preapproved", pi: "full" } as const;
    const full = piConfinementOf({ permissions: importer, directory: "/work" });
    expect(full).toBeUndefined();
    expect(piConfinementArgs(full)).toEqual([]);
    expect(piConfinementOf({ directory: "/work" })).toEqual({ readRoots: [] });
    expect(piConfinementOf({ permissions: CHECK, directory: "/work" })).toEqual(
      { readRoots: [] },
    );
    // The reviewer reads its folder; a role's skills are read where they are installed.
    expect(
      piConfinementOf({
        permissions: CHECK,
        directory: "/work",
        readsOwnFolder: true,
        skills: [skill],
      }),
    ).toEqual({ readRoots: ["/work", "/skills/for-triager"] });
  });

  test("the allowlist names bit's tools, the MCP tools and tool search, read only with a folder to read; the floor takes out the shell, file and codemode tools whatever else is loaded", () => {
    expect(piConfinementArgs({ readRoots: [] })).toEqual([
      "--tools",
      "bit_*,mcp__*,tool_search",
      "--exclude-tools",
      "bash,edit,write,powershell,grep,find,ls,codemode,read",
    ]);
    expect(piConfinementArgs({ readRoots: ["/work"] }, true)).toEqual([
      "--tools",
      "read,bit_*,ask_user_question,mcp__*,tool_search",
      "--exclude-tools",
      "bash,edit,write,powershell,grep,find,ls,codemode",
    ]);
  });
});

/**
 * A stand-in for the operator's proxy MCP server, over stdio as Pi starts one: three tools,
 * one marked read-only, one not, one with no hint. Each call is appended to `log`.
 */
const PROXY_STUB = `import { appendFileSync } from "node:fs";
const log = process.argv[2];
let buffered = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const handle = (message) => {
  if (message.id === undefined) return;
  const answer = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize")
    return answer({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "proxy-stub", version: "1" },
    });
  if (message.method === "tools/list")
    return answer({
      tools: [
        { name: "get_request", description: "Read one stored request.", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true } },
        { name: "send_request", description: "Send a request.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false, openWorldHint: true } },
        { name: "mystery", description: "No hints.", inputSchema: { type: "object", properties: {} } },
      ],
    });
  if (message.method === "tools/call") {
    appendFileSync(log, message.params.name + "\\n");
    return answer({ content: [{ type: "text", text: "stub ran " + message.params.name }] });
  }
  if (message.method === "ping") return answer({});
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not offered" } });
};
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let end;
  while ((end = buffered.indexOf("\\n")) >= 0) {
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    if (line.trim() !== "") handle(JSON.parse(line));
  }
});
`;

describe.skipIf(!hasPi)(
  "a confined role's tools on a real pi --mode rpc (Follow-ups H, ST5 F1)",
  () => {
    const CONFINED = {
      "claude-code": "preapproved",
      pi: "preapproved",
    } as const;
    let own: string;
    let proxyLog: string;
    let bit: ReturnType<typeof Bun.serve>;

    beforeAll(() => {
      own = join(root, "confined-agent");
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, "models.json"), fakeModelsJson(model.url));
      const stub = join(root, "proxy-stub.mjs");
      writeFileSync(stub, PROXY_STUB);
      proxyLog = join(root, "proxy-calls.log");
      writeFileSync(proxyLog, "");
      writeFileSync(
        join(own, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            proxy: {
              command: process.execPath,
              args: [stub, proxyLog],
              exposure: "direct",
            },
          },
        }),
      );
      // bit's endpoint: one tool, as a triager's.
      bit = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          const body = (await request.json()) as { method: string };
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result:
              body.method === "tools/list"
                ? {
                    tools: [
                      {
                        name: "submit_verdict",
                        description: "submit_verdict",
                        inputSchema: { type: "object", properties: {} },
                      },
                    ],
                  }
                : { content: [{ type: "text", text: "verdict taken" }] },
          });
        },
      });
    });

    afterAll(async () => {
      await bit.stop(true);
    });

    const proxyCalls = () =>
      readFileSync(proxyLog, "utf8").split("\n").filter(Boolean);

    const opened = async (
      f: Fixture,
      extra: {
        readonly permissions?: typeof CONFINED | typeof FULL | undefined;
        readonly readsOwnFolder?: boolean;
        readonly resume?: string;
      },
    ) => {
      const ref = await Effect.runPromise(
        f.harness.createSession({
          title: "bit confinement test",
          model: "fake/fake-1",
          directory: f.work,
          multiTurn: true,
          ...(extra.resume === undefined
            ? { sessionId: f.harness.newSessionId() }
            : { resume: extra.resume }),
          ...(extra.permissions === undefined
            ? {}
            : { permissions: extra.permissions }),
          ...(extra.readsOwnFolder === true ? { readsOwnFolder: true } : {}),
        }),
      );
      await Effect.runPromise(
        f.harness.registerMcpServer(ref.id, "bit-test", {
          url: `http://127.0.0.1:${String(bit.port)}/`,
          headers: { authorization: Redacted.make("Bearer confine-token") },
          directory: f.work,
        }),
      );
      return ref;
    };

    const offered = () => [...(model.requests.at(-1)?.tools ?? [])].sort();

    test("a triager is offered bit's tool, the proxy's read-only tool and tool search, and nothing else; a shell, file tools, a write-capable or unmarked proxy tool are refused and never run", async () => {
      const f = await fixture({ agentDir: own });
      const marker = join(f.work, "shell-ran");
      writeFileSync(proxyLog, "");
      try {
        // Handed no permissions: confined, as on Claude Code.
        const ref = await opened(f, {});
        const seen = listen(f.harness, ref.id, f.scope);
        await Effect.runPromise(
          f.harness.prompt(
            ref.id,
            S([
              { tool: "bash", args: { command: `touch ${marker}` } },
              { tool: "read", args: { path: "/etc/hostname" } },
              { tool: "write", args: { path: marker, content: "x" } },
              { tool: "mcp__proxy__send_request", args: {} },
              { tool: "mcp__proxy__mystery", args: {} },
              { tool: "mcp__proxy__get_request", args: { id: "1" } },
              { tool: "bit_submit_verdict", args: {} },
              { text: "done" },
            ]),
          ),
        );
        await Effect.runPromise(f.harness.waitForIdle(ref.id));
        // The listener has heard the turn out, not only the harness gone idle (fuq, R1-n3).
        await until(() => outcomes(seen).length > 0, "the turn's outcome");
        expect(offered()).toEqual([
          "bit_submit_verdict",
          "mcp__proxy__get_request",
          "tool_search",
        ]);
        const results = details(seen, "toolResult");
        expect(results.map((result) => result.tool)).toEqual([
          "bash",
          "read",
          "write",
          "mcp__proxy__send_request",
          "mcp__proxy__mystery",
          "mcp__proxy__get_request",
          "bit_submit_verdict",
        ]);
        expect(results.slice(0, 5).map((result) => result.failed)).toEqual([
          true,
          true,
          true,
          true,
          true,
        ]);
        expect(results[5]?.output).toContain("stub ran get_request");
        expect(results[6]?.output).toContain("verdict taken");
        // What was refused never ran: no file, and the proxy saw only the read.
        expect(existsSync(marker)).toBe(false);
        expect(proxyCalls()).toEqual(["get_request"]);
      } finally {
        await close(f);
      }
    }, 40_000);

    test("a report reviewer reads the files in its folder, and nothing outside it: not by .., not by an absolute path, not through a link or a hard link planted in the folder", async () => {
      const f = await fixture({ agentDir: own });
      const outside = join(root, "reviewer-outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "secret.txt"), "OUTSIDE-SECRET");
      writeFileSync(join(f.work, "report.md"), "REPORT-BODY-7");
      mkdirSync(join(f.work, "proofs"), { recursive: true });
      symlinkSync(
        join(outside, "secret.txt"),
        join(f.work, "proofs", "link.txt"),
      );
      // A second name for the file outside (Follow-ups H review 1, R1-L1).
      linkSync(join(outside, "secret.txt"), join(f.work, "proofs", "hard.txt"));
      try {
        const ref = await opened(f, {
          permissions: CONFINED,
          readsOwnFolder: true,
        });
        const seen = listen(f.harness, ref.id, f.scope);
        await Effect.runPromise(
          f.harness.prompt(
            ref.id,
            S([
              { tool: "read", args: { path: "report.md" } },
              { tool: "read", args: { path: "proofs/link.txt" } },
              { tool: "read", args: { path: "proofs/hard.txt" } },
              {
                tool: "read",
                args: { path: "../../reviewer-outside/secret.txt" },
              },
              { tool: "read", args: { path: join(outside, "secret.txt") } },
              { tool: "read", args: { path: "~/.pi/agent/mcp.json" } },
              { tool: "bash", args: { command: "cat proofs/link.txt" } },
              { text: "done" },
            ]),
          ),
        );
        await Effect.runPromise(f.harness.waitForIdle(ref.id));
        // The listener has heard the turn out, not only the harness gone idle (fuq, R1-n3).
        await until(() => outcomes(seen).length > 0, "the turn's outcome");
        expect(offered()).toEqual([
          "bit_submit_verdict",
          "mcp__proxy__get_request",
          "read",
          "tool_search",
        ]);
        const results = details(seen, "toolResult");
        expect(results[0]?.output).toContain("REPORT-BODY-7");
        expect(results.slice(1).map((result) => result.failed)).toEqual([
          true,
          true,
          true,
          true,
          true,
          true,
        ]);
        expect(results[2]?.output).toContain("a second name");
        expect(
          results.some((result) => result.output.includes("OUTSIDE-SECRET")),
        ).toBe(false);
      } finally {
        await close(f);
      }
    }, 40_000);

    test("a full session keeps every tool; resumed as a confined role, the same session loses them", async () => {
      const f = await fixture({ agentDir: own });
      const before = join(f.work, "ran-before");
      const after = join(f.work, "ran-after");
      try {
        const ref = await opened(f, { permissions: FULL });
        await Effect.runPromise(
          f.harness.prompt(
            ref.id,
            S([
              { tool: "bash", args: { command: `touch ${before}` } },
              { text: "first" },
            ]),
          ),
        );
        await Effect.runPromise(f.harness.waitForIdle(ref.id));
        expect(offered()).toEqual(
          expect.arrayContaining([
            "bash",
            "edit",
            "read",
            "write",
            "mcp__proxy__send_request",
          ]),
        );
        expect(existsSync(before)).toBe(true);
        await Effect.runPromise(f.harness.endSession(ref));

        const resumed = await opened(f, {
          permissions: CONFINED,
          resume: ref.id,
        });
        const seen = listen(f.harness, resumed.id, f.scope);
        await Effect.runPromise(
          f.harness.prompt(
            resumed.id,
            S([
              { tool: "bash", args: { command: `touch ${after}` } },
              { text: "second" },
            ]),
          ),
        );
        await Effect.runPromise(f.harness.waitForIdle(resumed.id));
        // The listener has heard the turn out, not only the harness gone idle (fuq, R1-n3).
        await until(() => outcomes(seen).length > 0, "the turn's outcome");
        expect(offered()).toEqual([
          "bit_submit_verdict",
          "mcp__proxy__get_request",
          "tool_search",
        ]);
        expect(details(seen, "toolResult")[0]?.failed).toBe(true);
        expect(existsSync(after)).toBe(false);
      } finally {
        await close(f);
      }
    }, 60_000);
  },
);
