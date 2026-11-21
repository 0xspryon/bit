/**
 * The task registry (goal port slice F): revisions, the gate on a session's write tools, a
 * session's own writes, and the watcher's "revision N is out".
 */
import { describe, expect, test } from "bun:test";

import { taskRevisionMessage, taskUnreadRefusal } from "@bit/prompts";
import { Effect, Layer, ManagedRuntime } from "effect";

import { SessionTasks, type TaskSession } from "./sessionTasks";

/** A session whose task is whatever `state.value` says, and what it was told. */
const scripted = (key = "attempt:a1") => {
  const state = { value: "v1", reads: 0 };
  const told: string[] = [];
  const session: TaskSession = {
    key,
    role: "worker",
    read: Effect.sync(() => {
      state.reads += 1;
      return { task: { value: state.value }, fingerprint: state.value };
    }),
    deliver: (text) =>
      Effect.sync(() => {
        told.push(text);
      }),
  };
  return { state, told, session };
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

describe("the watcher", () => {
  test("tells a session once that revision N is out, then leaves it until it reads", async () => {
    const { session, state, told } = scripted();
    await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        // Nothing is said to a session that has not read its task yet.
        state.value = "v0";
        yield* tasks.watchOnce;
        yield* tasks.read(session.key);
        yield* tasks.watchOnce;
        state.value = "v2";
        yield* tasks.watchOnce;
        state.value = "v3";
        yield* tasks.watchOnce;
        yield* tasks.watchOnce;
        const read = yield* tasks.read(session.key);
        expect(read.revision).toBe(3);
      }),
    );
    expect(told).toEqual([taskRevisionMessage(2)]);
  });

  test("an unregistered session is told nothing", async () => {
    const { session, state, told } = scripted();
    await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        yield* tasks.unregister(session.key);
        state.value = "v2";
        yield* tasks.watchOnce;
      }),
    );
    expect(told).toEqual([]);
  });
});
