/**
 * The task registry (goal port slice F): revisions, the gate on a session's write tools, a
 * session's own writes, and the "revision N is out" notice — which only rides with a message
 * bit is sending anyway, never on its own (fix 1, F review M1).
 */
import { describe, expect, test } from "bun:test";

import { taskRevisionMessage, taskUnreadRefusal } from "@bit/prompts";
import { Effect, Layer, ManagedRuntime } from "effect";

import { SessionTasks, type TaskSession } from "./sessionTasks";

/** A session whose task is whatever `state.value` says. */
const scripted = (key = "attempt:a1") => {
  const state = { value: "v1", reads: 0 };
  const session: TaskSession = {
    key,
    role: "worker",
    read: Effect.sync(() => {
      state.reads += 1;
      return { task: { value: state.value }, fingerprint: state.value };
    }),
  };
  return { state, session };
};

const withTasks = async <A>(
  body: (tasks: SessionTasks["Service"]) => Effect.Effect<A, unknown>,
): Promise<A> => {
  const runtime = ManagedRuntime.make(
    SessionTasks.layer as Layer.Layer<SessionTasks>,
  );
  try {
    return await runtime.runPromise(
      Effect.flatMap(SessionTasks, body).pipe(Effect.orDie),
    );
  } finally {
    await runtime.dispose();
  }
};

const write = (log: string[], what: string, after?: () => void) =>
  Effect.sync(() => {
    log.push(what);
    after?.();
    return what;
  });

describe("the gate", () => {
  test("a write before the task is read is refused, naming the revision; after the read it runs", async () => {
    const { session } = scripted();
    const log: string[] = [];
    const outcome = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        const before = yield* tasks.gated(session.key, write(log, "early"));
        const read = yield* tasks.read(session.key);
        const after = yield* tasks.gated(session.key, write(log, "late"));
        return { before, read, after };
      }),
    );
    expect(outcome.before).toEqual({
      _tag: "refused",
      detail: taskUnreadRefusal(1),
    });
    expect(outcome.read).toEqual({ revision: 1, task: { value: "v1" } });
    expect(outcome.after).toEqual({ _tag: "ran", value: "late" });
    expect(log).toEqual(["late"]);
  });

  test("a change by anyone else is the next revision, and closes the gate until it is read", async () => {
    const { session, state } = scripted();
    const log: string[] = [];
    const outcome = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        state.value = "v2";
        const refused = yield* tasks.gated(session.key, write(log, "stale"));
        const read = yield* tasks.read(session.key);
        const ran = yield* tasks.gated(session.key, write(log, "fresh"));
        return { refused, read, ran };
      }),
    );
    expect(outcome.refused).toEqual({
      _tag: "refused",
      detail: taskUnreadRefusal(2),
    });
    expect(outcome.read.revision).toBe(2);
    expect(outcome.ran._tag).toBe("ran");
    expect(log).toEqual(["fresh"]);
  });

  test("a session's own write does not close its gate", async () => {
    const { session, state } = scripted();
    const log: string[] = [];
    const outcome = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        // add_intent: the write itself changes the graph the task is built from.
        const own = yield* tasks.gated(
          session.key,
          write(log, "add", () => {
            state.value = "v1+mine";
          }),
        );
        const next = yield* tasks.gated(session.key, write(log, "again"));
        return { own, next, read: yield* tasks.read(session.key) };
      }),
    );
    expect(outcome.own._tag).toBe("ran");
    expect(outcome.next._tag).toBe("ran");
    expect(outcome.read.revision).toBe(1);
    expect(log).toEqual(["add", "again"]);
  });

  test("a key nobody registered is not gated, and has no task to read", async () => {
    const outcome = await withTasks((tasks) =>
      Effect.gen(function* () {
        return {
          ran: yield* tasks.gated("attempt:unknown", Effect.succeed("x")),
          read: yield* Effect.result(tasks.read("attempt:unknown")),
        };
      }),
    );
    expect(outcome.ran).toEqual({ _tag: "ran", value: "x" });
    expect(outcome.read._tag).toBe("Failure");
  });
});

describe("the notice a message carries (fix 1, F review M1)", () => {
  test("none before the session read anything, none while it has read the current revision", async () => {
    const { session, state } = scripted("goal:g1");
    const notices = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        // Its opening already tells it to read its task: no notice before the first read,
        // even when the task moved.
        state.value = "v0";
        const unread = yield* tasks.noticeFor(session.key);
        yield* tasks.read(session.key);
        const current = yield* tasks.noticeFor(session.key);
        return { unread, current };
      }),
    );
    expect(notices).toEqual({ unread: undefined, current: undefined });
  });

  test("a revision it has not read goes with the next message bit sends, once; the gate stays closed until it reads", async () => {
    const { session, state } = scripted("goal:g1");
    const log: string[] = [];
    const outcome = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        // Changed while the session is idle: nothing is sent, nothing is queued.
        state.value = "v2";
        const first = yield* tasks.noticeFor(session.key);
        const second = yield* tasks.noticeFor(session.key);
        const refused = yield* tasks.gated(session.key, write(log, "stale"));
        // Moved again before it read: the next message carries the new revision.
        state.value = "v3";
        const third = yield* tasks.noticeFor(session.key);
        const read = yield* tasks.read(session.key);
        const afterRead = yield* tasks.noticeFor(session.key);
        return { first, second, refused, third, read, afterRead };
      }),
    );
    expect(outcome.first).toBe(taskRevisionMessage(2));
    expect(outcome.second).toBeUndefined();
    expect(outcome.refused).toEqual({
      _tag: "refused",
      detail: taskUnreadRefusal(2),
    });
    expect(outcome.third).toBe(taskRevisionMessage(3));
    expect(outcome.read.revision).toBe(3);
    expect(outcome.afterRead).toBeUndefined();
    expect(log).toEqual([]);
  });

  test("a revision the session read through its refusal is dropped: the next message carries nothing", async () => {
    const { session, state } = scripted("goal:g1");
    const notice = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        state.value = "v2";
        // Mid-turn: its write is refused, it reads, its write lands.
        yield* tasks.gated(session.key, Effect.void);
        yield* tasks.read(session.key);
        yield* tasks.gated(session.key, Effect.void);
        return yield* tasks.noticeFor(session.key);
      }),
    );
    expect(notice).toBeUndefined();
  });

  test("an unregistered session has no notice", async () => {
    const { session, state } = scripted();
    const notice = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        yield* tasks.unregister(session.key);
        state.value = "v2";
        return yield* tasks.noticeFor(session.key);
      }),
    );
    expect(notice).toBeUndefined();
  });
});
