/** The role list's permission map, per harness (goal-loop slice 6b, goal port P8). */
import { describe, expect, test } from "bun:test";

import {
  RETIRED_ROLE_TOOLS,
  ROLE_PERMISSIONS,
  ROLE_TOOLS,
  ROLES,
  SESSION_TIE_RULE,
  fullAccessExplanation,
  roleSystemPrompt,
  runsWithFullAccess,
  sessionPermissions,
} from "./index";

describe("each role's permissions, per harness", () => {
  test("on Claude Code, workers, the goal agent and the planner's main agent run with full permissions; the importer keeps what is pre-approved, and the checks, the butler and the challengers only read, with no shell (Follow-ups L)", () => {
    expect(ROLE_PERMISSIONS["claude-code"]).toEqual({
      importer: "preapproved",
      goal: "full",
      main: "full",
      worker: "full",
      challenger: "reads",
      // Confined to reading here (findings loop F4): it must never be able to send a
      // request. Confined on Pi too since Follow-ups H; no shell since Follow-ups L.
      triager: "reads",
      // Housekeeping through bit's tools only (surface tree ST3b-1).
      butler: "reads",
      // Read-only like the triager (findings loop F6b).
      report_reviewer: "reads",
      // Reads another agent's record and answers one question (round fallback1).
      main_evaluator: "reads",
      worker_evaluator: "reads",
    });
  });

  test("on Pi the checks, the butler and the challengers are confined as on Claude Code; the importer, which reads pages with its shell, stays full (Follow-ups H, ST5 F1)", () => {
    expect(ROLE_PERMISSIONS.pi).toEqual({
      importer: "full",
      goal: "full",
      main: "full",
      worker: "full",
      challenger: "preapproved",
      triager: "preapproved",
      butler: "preapproved",
      report_reviewer: "preapproved",
      main_evaluator: "preapproved",
      worker_evaluator: "preapproved",
    });
  });

  test("every role Pi confines is one Claude Code confines: Pi is never stricter than the map says Claude Code is", () => {
    for (const role of ROLES)
      if (ROLE_PERMISSIONS.pi[role.id] !== "full")
        expect(ROLE_PERMISSIONS["claude-code"][role.id]).not.toBe("full");
  });

  test("every role Pi starts without a shell has none on Claude Code either, but the importer, which reads its pages there with WebFetch (Follow-ups L)", () => {
    for (const role of ROLES)
      if (ROLE_PERMISSIONS.pi[role.id] !== "full")
        expect(ROLE_PERMISSIONS["claude-code"][role.id]).toBe("reads");
    expect(ROLE_PERMISSIONS["claude-code"].importer).toBe("preapproved");
  });

  test("every role in the list has an entry on every driver, and there are exactly two drivers", () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(["claude-code", "pi"]);
    for (const row of Object.values(ROLE_PERMISSIONS))
      expect(Object.keys(row).sort()).toEqual(
        ROLES.map((role) => role.id).sort(),
      );
  });

  test("a session is handed its role's entry on every driver, and each harness reads its own (Follow-ups H)", () => {
    for (const role of ROLES)
      expect(sessionPermissions(role.id)).toEqual({
        "claude-code": ROLE_PERMISSIONS["claude-code"][role.id],
        pi: ROLE_PERMISSIONS.pi[role.id],
      });
  });

  test("the full-access mark follows the driver's row; an unknown driver reads as Claude Code's", () => {
    expect(runsWithFullAccess("challenger", "claude-code")).toBe(false);
    expect(runsWithFullAccess("importer", "claude-code")).toBe(false);
    expect(runsWithFullAccess("worker", "claude-code")).toBe(true);
    expect(runsWithFullAccess("challenger", "pi")).toBe(false);
    expect(runsWithFullAccess("importer", "pi")).toBe(true);
    // A driver this build no longer has (OpenCode, removed in goal port C1) is read as
    // Claude Code's row, as any unknown driver is: an old OpenCode importer row is not
    // marked full access.
    expect(runsWithFullAccess("importer", "opencode")).toBe(false);
    expect(runsWithFullAccess("challenger", undefined)).toBe(false);
    expect(runsWithFullAccess("goal", undefined)).toBe(true);
    expect(runsWithFullAccess("challenger", "toString")).toBe(false);
  });
});

describe("a role's card says what its tools write, and nothing its tools cannot (ST3b-1 review 2, N3)", () => {
  // The words a card uses for a write, and the tools that make it.
  const WRITES = [
    { words: "questions to you", tools: ["ask_operator"] },
    { words: "notes it resolves", tools: ["resolve_planner_note"] },
    {
      words: "constraints",
      // The goal agent's on the operator's word (round savepause1).
      tools: ["propose_constraint", "judge_constraint", "save_constraint"],
    },
    { words: "facts", tools: ["save_fact"] },
    { words: "stops of stray workers", tools: ["stop_attempt"] },
    { words: "Steers into running workers", tools: ["steer_attempt"] },
  ] as const;

  test("each write a card names is one the role has a tool for, and each such tool is named", () => {
    for (const role of ROLES) {
      const tools: readonly string[] = ROLE_TOOLS[role.id];
      for (const write of WRITES) {
        const has = write.tools.some((tool) => tools.includes(tool));
        expect(
          `${role.id} ${write.words}: ${String(role.writes.includes(write.words))}`,
        ).toBe(`${role.id} ${write.words}: ${String(has)}`);
      }
    }
  });

  test("the butler's card: it judges constraints and asks the operator nothing", () => {
    const butler = ROLES.find((role) => role.id === "butler");
    expect(butler?.writes).toBe(
      "Steers into running workers, stops of stray workers, the housekeeping notes it resolves, its judgement of the constraints workers propose and the ids it merges into one path segment; it asks you nothing, creates no intent and saves no draft",
    );
    expect(ROLE_TOOLS.butler as readonly string[]).not.toContain(
      "ask_operator",
    );
    expect(ROLE_TOOLS.butler as readonly string[]).toContain(
      "judge_constraint",
    );
  });

  test("no role is offered register_fact, and each role that had it is answered in a sentence (ST3b-2)", () => {
    for (const role of ROLES)
      expect(role.tools as readonly string[]).not.toContain("register_fact");
    for (const role of ["main", "challenger", "goal", "worker"] as const)
      expect(RETIRED_ROLE_TOOLS[role]?.["register_fact"]).toContain(
        "register_fact is gone",
      );
  });

  test("the worker's card names the constraints it proposes", () => {
    expect(ROLES.find((role) => role.id === "worker")?.writes).toBe(
      "Observations, the assets it finds, the constraints it proposes for the butler or you to approve, and its report on a finding intent",
    );
  });
});

describe("what the full-access mark says, per harness (slice 6c §7, goal port D1)", () => {
  test("Claude Code names the operator's own limits; Pi says it has none; an unknown driver reads as Claude Code", () => {
    expect(fullAccessExplanation("claude-code")).toBe(
      "Can run any command; your own Claude Code deny rules and hooks still apply.",
    );
    expect(fullAccessExplanation("pi")).toBe(
      "Pi has no permission gate: it can run any command.",
    );
    expect(fullAccessExplanation(undefined)).toBe(
      fullAccessExplanation("claude-code"),
    );
  });
});

describe("a check is confined on both harnesses, so no full-access mark is drawn for one (Follow-ups H)", () => {
  test("neither the triager nor the report reviewer runs with full access on either driver, nor on one this server no longer configures", () => {
    for (const role of ["triager", "report_reviewer"] as const)
      for (const driver of ["claude-code", "pi", "opencode", undefined])
        expect(runsWithFullAccess(role, driver)).toBe(false);
  });

  test("a Pi role that stays full is still marked, with Pi's sentence", () => {
    expect(runsWithFullAccess("importer", "pi")).toBe(true);
    expect(runsWithFullAccess("worker", "pi")).toBe(true);
    expect(runsWithFullAccess("butler", "pi")).toBe(false);
    expect(runsWithFullAccess("challenger", "pi")).toBe(false);
    expect(fullAccessExplanation("pi")).toBe(
      "Pi has no permission gate: it can run any command.",
    );
  });
});

describe("what bit's own rules tell a triager, on any harness (F4 review 1)", () => {
  /** Line breaks moved when Follow-ups J rewrapped the paragraph: compared with spaces collapsed. */
  const flat = (text: string): string => text.replace(/\s+/g, " ");
  const prompt = roleSystemPrompt("persona", { role: "triager" });

  test("M1: it never runs a command or sends a request, and is not told it could (Follow-ups H)", () => {
    expect(prompt).toContain(
      "never run a command against the target, send it a request, or replay or edit a\nstored one, even with a tool that would let you.",
    );
    // Confined on both harnesses now: no sentence offers it a shell or file tools.
    expect(prompt).not.toMatch(/a shell|file tools|could run/);
  });

  test("the report reviewer reads with its file-reading tool and is not told it has a shell (Follow-ups H)", () => {
    const reviewer = roleSystemPrompt("persona", { role: "report_reviewer" });
    expect(reviewer).toContain("with your file-reading tool");
    expect(reviewer).not.toMatch(/a shell|file edits|could run/);
  });

  test("L2: it establishes which session sent each cited request and says so; a session header it cannot see is couldn't check, never valid", () => {
    expect(flat(prompt)).toContain(
      flat(
        "For each session that needs one, read which session sent the request — its Cookie,\nAuthorization or other session header",
      ),
    );
    expect(flat(prompt)).toContain(
      "Say in your reason which actor sent each request the claim depends on.",
    );
    expect(flat(prompt)).toContain(
      flat(
        "A session header the proxy shows redacted, or not at all: you cannot see who sent it.\n  Answer couldnt_check with cause proxy_unreachable and say the session headers were hidden.",
      ),
    );
    expect(flat(prompt)).toContain(
      flat(
        "Never answer valid for a request whose session you could not tie to the actor.",
      ),
    );
  });

  test("it ties each session the claim depends on from the cited requests alone, by its identity request, and an untied one is a dismissal the worker can fix (Follow-ups I, ST5b F1; Follow-ups M, item 2)", () => {
    expect(prompt).toContain(SESSION_TIE_RULE);
    // An order's owner field is not that tie (Follow-ups J, seen live on CC Haiku and Pi flash).
    expect(flat(prompt)).toContain(
      "neither does an object's owner in a response: it names whose object was read, not who read it.",
    );
    expect(flat(prompt)).toContain(
      "Tie sessions from the cited requests alone; do not search the proxy history for what the worker did not cite.",
    );
    expect(flat(prompt)).toContain(
      flat(
        "A session the claim depends on that no cited request ties to its actor: the evidence does\n  not show who sent that request, and the worker can fix that. Answer dismissed",
      ),
    );
    expect(flat(prompt)).not.toContain("the login whose response issued");
  });

  test("a claim about no account has no session to tie: its requests are checked for carrying no credentials (Follow-ups J, R1-n1: R5; Follow-ups M, item 2)", () => {
    expect(flat(prompt)).toContain(
      "A claim about no account — anyone without a session can do it: there is no session to tie. Check instead that each request it depends on carries no credentials",
    );
    expect(flat(prompt)).toContain(
      "A request a claim about no account depends on that carries credentials: answer dismissed",
    );
  });
});
