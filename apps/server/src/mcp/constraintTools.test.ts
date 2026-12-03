/**
 * The constraint tools' own credential checks (surface tree ST3b-2): what a role without
 * the tool gets if a credential of its kind ever reaches the handler. The tool lists keep
 * these unreachable today, so the handler's refusal is held here (ST3c, L4: X4).
 */
import { describe, expect, test } from "bun:test";

import { Effect } from "effect";

import type { TargetStores } from "../persistence/targetStores";
import { readConstraintsHandler } from "./constraintTools";
import { McpInvocation } from "./invocation";

/** A store the refusal never opens: any use of it fails the test. */
const untouched = new Proxy(
  {},
  {
    get: () => {
      throw new Error("the store was opened for a credential that is refused");
    },
  },
) as TargetStores["Service"];

describe("read_constraints", () => {
  test("refuses an importer's and a triager's credential before it reads anything", async () => {
    const callers = [
      {
        _tag: "importer" as const,
        callerScope: "t/importer/imp-1",
        targetId: "t",
        importId: "imp-1",
      },
      {
        _tag: "triager" as const,
        callerScope: "t/triager/tri-1",
        targetId: "t",
        triageId: "tri-1",
        runId: "run-1",
      },
    ];
    for (const caller of callers) {
      const result = await Effect.runPromise(
        Effect.result(
          readConstraintsHandler(untouched)({}).pipe(
            Effect.provideService(McpInvocation, caller),
          ),
        ),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toBe("unauthorized");
        expect(result.failure.detail).toContain("nothing was read");
      }
    }
  });
});
