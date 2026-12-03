/**
 * The task registry (goal port slice F): revisions, the gate on a session's write tools, a
 * session's own writes, and the "revision N is out" notice — which only rides with a message
 * bit is sending anyway, never on its own (fix 1, F review M1).
 */
import { describe, expect, test } from "bun:test";

import { taskRevisionMessage, taskUnreadRefusal } from "@bit/prompts";
import { Effect, Layer, Logger, ManagedRuntime } from "effect";

import {
  CLAUDE_CODE_INLINE_MAX_CHARS,
  SessionTasks,
  type TaskSession,
} from "./sessionTasks";

/** A session whose task is whatever `state.value` says. */
const scripted = (key = "attempt:a1") => {
  const state = { value: "v1", reads: 0 };
  const session: TaskSession = {
    key,
    // A goal chat's key is the one kind opened again under the same key.
    role: key.startsWith("goal:") ? "goal" : "worker",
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
        // create_exploration_intent: the write itself changes the graph the task is built from.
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
        // The message carrying it was accepted.
        if (first !== undefined) yield* first.told;
        const second = yield* tasks.noticeFor(session.key);
        const refused = yield* tasks.gated(session.key, write(log, "stale"));
        // Moved again before it read: the next message carries the new revision.
        state.value = "v3";
        const third = yield* tasks.noticeFor(session.key);
        if (third !== undefined) yield* third.told;
        const read = yield* tasks.read(session.key);
        const afterRead = yield* tasks.noticeFor(session.key);
        return { first, second, refused, third, read, afterRead };
      }),
    );
    expect(outcome.first?.text).toBe(taskRevisionMessage(2));
    expect(outcome.second).toBeUndefined();
    expect(outcome.refused).toEqual({
      _tag: "refused",
      detail: taskUnreadRefusal(2),
    });
    expect(outcome.third?.text).toBe(taskRevisionMessage(3));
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
        const registration = yield* tasks.register(session);
        yield* tasks.read(session.key);
        yield* registration.release;
        state.value = "v2";
        return yield* tasks.noticeFor(session.key);
      }),
    );
    expect(notice).toBeUndefined();
  });

  test("a message the harness refused leaves the revision untold: the next message carries it (F review 2 L2)", async () => {
    const { session, state } = scripted("goal:g1");
    const outcome = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        state.value = "v2";
        // Taken for a message the harness then refused: `told` is never run.
        const refusedSend = yield* tasks.noticeFor(session.key);
        const retry = yield* tasks.noticeFor(session.key);
        if (retry !== undefined) yield* retry.told;
        const afterAccept = yield* tasks.noticeFor(session.key);
        return { refusedSend, retry, afterAccept };
      }),
    );
    expect(outcome.refusedSend?.text).toBe(taskRevisionMessage(2));
    expect(outcome.retry?.text).toBe(taskRevisionMessage(2));
    expect(outcome.afterAccept).toBeUndefined();
  });

  test("an older notice told late does not un-tell a newer revision", async () => {
    const { session, state } = scripted("goal:g1");
    const after = await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        state.value = "v2";
        const older = yield* tasks.noticeFor(session.key);
        state.value = "v3";
        const newer = yield* tasks.noticeFor(session.key);
        if (newer !== undefined) yield* newer.told;
        if (older !== undefined) yield* older.told;
        return yield* tasks.noticeFor(session.key);
      }),
    );
    expect(after).toBeUndefined();
  });
});

describe("registrations (B1, F review 2 L1 and nit)", () => {
  test("an old registration's release leaves a newer one under the same key: the reopened session stays gated and keeps its task", async () => {
    const old = scripted("goal:gs1");
    const reopened = scripted("goal:gs1");
    const log: string[] = [];
    const outcome = await withTasks((tasks) =>
      Effect.gen(function* () {
        const first = yield* tasks.register(old.session);
        // A message reopened the session while the old one was still closing…
        yield* tasks.register(reopened.session);
        // …and the old close's afterClose now runs.
        yield* first.release;
        const gated = yield* tasks.gated("goal:gs1", write(log, "early"));
        const read = yield* Effect.result(tasks.read("goal:gs1"));
        return { gated, read };
      }),
    );
    expect(outcome.gated._tag).toBe("refused");
    expect(outcome.read._tag).toBe("Success");
    expect(log).toEqual([]);
    expect(reopened.state.reads).toBeGreaterThan(0);
    expect(old.state.reads).toBe(0);
  });

  test("its own release removes it", async () => {
    const { session } = scripted("goal:gs1");
    const read = await withTasks((tasks) =>
      Effect.gen(function* () {
        const registration = yield* tasks.register(session);
        yield* registration.release;
        return yield* Effect.result(tasks.read(session.key));
      }),
    );
    expect(read._tag).toBe("Failure");
  });

  test("a key registered again starts one past the revision its earlier registration reached", async () => {
    const first = scripted("goal:gs1");
    const second = scripted("goal:gs1");
    const revisions = await withTasks((tasks) =>
      Effect.gen(function* () {
        const registration = yield* tasks.register(first.session);
        const r1 = (yield* tasks.read("goal:gs1")).revision;
        first.state.value = "v2";
        const r2 = (yield* tasks.read("goal:gs1")).revision;
        yield* registration.release;
        // Reopened after the close: a fresh registration under the same id.
        yield* tasks.register(second.session);
        const r3 = (yield* tasks.read("goal:gs1")).revision;
        return { r1, r2, r3 };
      }),
    );
    expect([revisions.r1, revisions.r2, revisions.r3]).toEqual([1, 2, 3]);
  });

  test("an ended attempt's revision is not kept for the process's life; a goal chat's is (goal port W1, B1 review nit)", async () => {
    const attempt = scripted("attempt:a1");
    const again = scripted("attempt:a1");
    const revisions = await withTasks((tasks) =>
      Effect.gen(function* () {
        const registration = yield* tasks.register(attempt.session);
        yield* tasks.read("attempt:a1");
        attempt.state.value = "v2";
        const before = (yield* tasks.read("attempt:a1")).revision;
        yield* registration.release;
        // Never happens to an attempt; if it did, nothing of the first is remembered.
        yield* tasks.register(again.session);
        const after = (yield* tasks.read("attempt:a1")).revision;
        return { before, after };
      }),
    );
    expect(revisions).toEqual({ before: 2, after: 1 });
  });
});

describe("each read is logged with its size (ST3c, item 9)", () => {
  test("a task Claude Code reads whole is info; one over its inline limit is a warning naming the limit", async () => {
    const logged: { level: string; message: unknown }[] = [];
    const capture = Logger.make<unknown, void>(({ message, logLevel }) => {
      logged.push({ level: logLevel, message });
    });
    const { state, session } = scripted("round:r1");
    await withTasks((tasks) =>
      Effect.gen(function* () {
        yield* tasks.register(session);
        yield* tasks.read(session.key);
        state.value = "x".repeat(CLAUDE_CODE_INLINE_MAX_CHARS);
        yield* tasks.read(session.key);
      }).pipe(Effect.provide(Logger.layer([capture]))),
    );
    const said = logged.map(({ level, message }) => [
      level,
      JSON.stringify(message),
    ]);
    const small = said.find(([, text]) => text?.includes("read its task"));
    expect(small?.[0]).toBe("Info");
    // {"revision":1,"task":{"value":"v1"}} is 36 characters.
    expect(small?.[1]).toContain('"chars":36');
    const large = said.find(([, text]) => text?.includes("inline limit"));
    expect(large?.[0]).toBe("Warn");
    expect(large?.[1]).toContain(
      `"limit":${String(CLAUDE_CODE_INLINE_MAX_CHARS)}`,
    );
    expect(large?.[1]).toContain('"key":"round:r1"');
  });
});
