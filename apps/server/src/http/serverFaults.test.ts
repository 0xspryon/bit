import { describe, expect, test } from "bun:test";
import { Effect, Layer, Logger } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { itemsOf, startRecorder } from "../errors/recorder";
import { initErrorReporting, reportingLogger } from "../errors/reporting";
import { DatabaseError } from "../persistence/sql";
import {
  errorChainLine,
  logServerFaults,
  withoutSecrets,
} from "./serverFaults";

/** A router with a route that fails each way a route can, behind the listener's options. */
const listener = (more: readonly Logger.Logger<unknown, unknown>[] = []) => {
  const lines: string[] = [];
  const capture = Logger.make<unknown, void>(({ message, logLevel }) => {
    lines.push(
      `${logLevel}: ${(Array.isArray(message) ? message : [message]).map(String).join(" ")}`,
    );
  });
  const routes = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "POST",
        "/write",
        Effect.die(
          new DatabaseError({
            operation: "transaction",
            reason: "ConstraintError",
            // The driver's chain, as `asDatabaseError` wraps it: a statement error over
            // its classified reason over the driver's own error.
            cause: Object.assign(new Error("Failed to execute statement"), {
              _tag: "SqlError",
              cause: Object.assign(new Error("Failed to execute statement"), {
                _tag: "UniqueViolation",
                cause: Object.assign(
                  new Error(
                    "UNIQUE constraint failed: events.sequence\n(Authorization: Bearer s3cr3t-token)",
                  ),
                  { name: "SQLiteError" },
                ),
              }),
            }),
          }),
        ),
      );
      yield* router.add("GET", "/slow", Effect.never);
      yield* router.add(
        "GET",
        "/fine",
        Effect.sync(() => HttpServerResponse.jsonUnsafe({ ok: true })),
      );
      yield* router.add(
        "GET",
        "/refused",
        Effect.sync(() =>
          HttpServerResponse.jsonUnsafe({ _tag: "Refused" }, { status: 409 }),
        ),
      );
    }),
  );
  const web = HttpRouter.toWebHandler(
    Layer.mergeAll(routes, Logger.layer([capture, ...more])),
    { disableLogger: true, middleware: logServerFaults },
  );
  return { web, lines };
};

describe("a server fault leaves one log line (bug-forge C2, C1 review 3)", () => {
  test("a write that dies answers 500 and logs its method, path, status and cause, without the query or a token", async () => {
    const { web, lines } = listener();
    try {
      const response = await web.handler(
        new Request("http://bit.test/write?session=gs_1", {
          method: "POST",
          headers: { authorization: "Bearer s3cr3t-token" },
        }),
      );
      expect(response.status).toBe(500);
      const errors = lines.filter((line) => line.startsWith("Error"));
      expect(errors).toHaveLength(1);
      // One line (fix 1, L1): the cause chain's tags and messages, not Effect's stacks.
      expect(errors[0]).toBe(
        "Error: POST /write answered 500: DatabaseError: transaction failed: ConstraintError \u2190 SqlError: Failed to execute statement \u2190 UniqueViolation \u2190 SQLiteError: UNIQUE constraint failed: events.sequence (Authorization: Bearer [redacted])",
      );
      expect(errors[0]).not.toContain("\n");
      expect(errors[0]).not.toContain("session=gs_1");
      expect(lines.join("\n")).not.toContain("s3cr3t-token");
    } finally {
      await web.dispose();
    }
  });

  test("the fault is reported with its whole cause, its method and its path, and the line stays one line (release design §6)", async () => {
    const recorder = await startRecorder();
    const reporter = await initErrorReporting({
      dsn: recorder.dsn,
      release: "bit@0.0.0-test",
      environment: "test",
      processHandlers: false,
    });
    if (reporter === undefined) throw new Error("reporting did not start");
    const { web, lines } = listener([reportingLogger(reporter)]);
    try {
      const response = await web.handler(
        new Request("http://bit.test/write?session=gs_1", { method: "POST" }),
      );
      expect(response.status).toBe(500);
      await reporter.flush(5_000);
      const events = itemsOf(recorder.envelopes(), "event");
      expect(events).toHaveLength(1);
      expect(events[0]?.["tags"]).toMatchObject({
        method: "POST",
        path: "/write",
      });
      expect(
        String((events[0]?.["extra"] as Record<string, unknown>)["cause"]),
      ).toContain("DatabaseError");
      expect(JSON.stringify(events[0])).toContain(
        "UNIQUE constraint failed: events.sequence",
      );
      expect(lines.filter((line) => line.startsWith("Error"))).toHaveLength(1);
    } finally {
      await web.dispose();
      await reporter.close(2_000);
      await recorder.stop();
    }
  });

  test("an answered request, a refusal included, logs nothing", async () => {
    const { web, lines } = listener();
    try {
      expect(
        (await web.handler(new Request("http://bit.test/fine"))).status,
      ).toBe(200);
      expect(
        (await web.handler(new Request("http://bit.test/refused"))).status,
      ).toBe(409);
      expect(lines).toEqual([]);
    } finally {
      await web.dispose();
    }
  });

  test("a failure that answers 4xx is not a fault: no route logs nothing (R2)", async () => {
    const { web, lines } = listener();
    try {
      expect(
        (await web.handler(new Request("http://bit.test/nowhere"))).status,
      ).toBe(404);
      expect(lines).toEqual([]);
    } finally {
      await web.dispose();
    }
  });

  test("a client that hangs up is not a fault and logs nothing (R3)", async () => {
    const { web, lines } = listener();
    try {
      const abort = new AbortController();
      const answered = web.handler(
        new Request("http://bit.test/slow", { signal: abort.signal }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      abort.abort();
      expect((await answered).status).toBe(499);
      expect(lines).toEqual([]);
    } finally {
      await web.dispose();
    }
  });

  test("a long chain is cut: at most six links, each message bounded", () => {
    let error: Error | undefined;
    for (let depth = 0; depth < 10; depth += 1) {
      error = Object.assign(new Error(`m${String(depth)} ${"x".repeat(400)}`), {
        cause: error,
      });
    }
    const line = errorChainLine(error);
    expect(line.split(" \u2190 ")).toHaveLength(6);
    expect(line.length).toBeLessThan(6 * 320);
    expect(line).not.toContain("x".repeat(300));
  });

  test("a bearer token quoted anywhere in a message is masked", () => {
    expect(withoutSecrets("header was Bearer abc.def-123, then more")).toBe(
      "header was Bearer [redacted], then more",
    );
  });
});
