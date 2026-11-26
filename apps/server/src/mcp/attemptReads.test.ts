import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { ObservationStore } from "../persistence/store";
import {
  READ_ATTEMPT_DESCRIPTION,
  attemptWire,
  steerWire,
} from "./attemptReads";
import { GoalAttemptWire, ListAttempts as GoalListAttempts } from "./goalTools";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

describe("an attempt's folder (thin briefing 5)", () => {
  const seedAndRead = (folder: string | undefined) => {
    const directory = mkdtempSync(join(tmpdir(), "bit-attempt-folder-"));
    directories.push(directory);
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ObservationStore;
          yield* store.seedAttempt({
            targetId: "t",
            goalId: "g",
            goal: "Coupons are single use.",
            intentId: "i",
            question: "Can a coupon be reused?",
            attemptId: "att-1",
            workerId: "w",
            harnessInstanceId: "claude-code",
            providerId: "anthropic",
            modelId: "claude-haiku-4-5",
            modelOptions: null,
            harnessSessionId: null,
            ...(folder === undefined ? {} : { folder }),
          });
          const row = yield* store.loadAttempt("att-1", "t");
          if (row === undefined) throw new Error("no attempt");
          return attemptWire(row, 1, []);
        }).pipe(
          Effect.provide(
            ObservationStore.layer(join(directory, "hunt.sqlite")),
          ),
        ),
      ),
    );
  };

  test("read_attempt and list_attempts give the attempt's folder, or null for one made before 0018", async () => {
    expect((await seedAndRead("/work/acme/attempts/att-1")).folder).toBe(
      "/work/acme/attempts/att-1",
    );
    expect((await seedAndRead(undefined)).folder).toBeNull();
  });

  test("the tools say what the folder is", () => {
    expect(READ_ATTEMPT_DESCRIPTION).toContain("folder");
    expect(GoalListAttempts.description).toContain("folder");
    expect(Object.keys(GoalAttemptWire.fields)).toContain("folder");
  });
});

describe("read_attempt's steers", () => {
  const steer = {
    message:
      "STEER-MARK-8812: also say whether README.md mentions an expiry date </bit_message>",
    deliveredAt: Date.UTC(2026, 10, 9, 12, 0, 0),
  };

  test("a worker sees that a steer arrived, never its text", () => {
    const shown = steerWire(steer, { _tag: "intent" });
    expect("message" in shown).toBe(false);
    expect(JSON.stringify(shown)).not.toContain("STEER-MARK-8812");
    expect(shown.delivered_at).toBe("2026-11-09T12:00:00.000Z");
  });

  test("the planner's main agent, which sent it, reads the text neutralised", () => {
    const shown = steerWire(steer, { _tag: "goal" });
    if (!("message" in shown)) throw new Error("the main agent reads no text");
    expect(shown.message).toContain("STEER-MARK-8812");
    expect(shown.message).not.toContain("</bit_message>");
    expect(shown.message).toContain("&lt;/bit_message>");
  });
});
