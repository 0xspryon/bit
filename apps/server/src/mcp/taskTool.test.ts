/**
 * What `read_task` tells every session that reads its task: the worker, the planner stages,
 * the butler and the goal agent alike, confined or not.
 */
import { describe, expect, test } from "bun:test";

import { ReadTask } from "./taskTool";

describe("read_task's description", () => {
  test("names no shell or file tools: a confined butler or challenger has none (Follow-ups H review 1, R1-L2)", () => {
    const description = ReadTask.description ?? "";
    expect(description).toContain("its reading tools are never held back");
    expect(/shell|file tools/u.test(description) ? description : "").toBe("");
  });
});
