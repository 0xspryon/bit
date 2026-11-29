import { describe, expect, test } from "bun:test";
import { Effect, Layer, Logger } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { DatabaseError } from "../persistence/sql";
import { logServerFaults, withoutSecrets } from "./serverFaults";

/** A router with a route that fails each way a route can, behind the listener's options. */
const listener = () => {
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
            cause: new Error(
              "UNIQUE constraint failed: events.sequence (Authorization: Bearer s3cr3t-token)",
            ),
          }),
        ),
      );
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
    Layer.mergeAll(routes, Logger.layer([capture])),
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
      expect(errors[0]).toContain("POST /write answered 500");
      expect(errors[0]).toContain("transaction failed: ConstraintError");
      expect(errors[0]).not.toContain("session=gs_1");
      expect(errors.join("\n")).not.toContain("s3cr3t-token");
    } finally {
      await web.dispose();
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

  test("a bearer token quoted anywhere in a message is masked", () => {
    expect(withoutSecrets("header was Bearer abc.def-123, then more")).toBe(
      "header was Bearer [redacted], then more",
    );
  });
});
