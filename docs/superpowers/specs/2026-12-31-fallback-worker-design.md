# A fallback worker — design

Status: approved by the operator, 2026-12-31. Follows section 2 of `2026-12-27-yolo-and-full-access-design.md` (the
fallback main agent) and does the same for the workers of an intent.

## Why

A worker's negative should count only when the worker really tested the question. Today a model that declines part of its
work in its own words and still records Negative settles the intent, and the planner builds on it. A worker its provider
stopped reads as one that failed. On 2026-12-28 workers on two Claude models were stopped in the operator's own lab goal.

**Goals**

- A refused worker's Negative or Inconclusive never settles an intent.
- When no worker gave a real answer, a worker on another model family tries before the intent ends.

**Not goals**

- A way around the operator's own rules: declining because of the scope or a constraint is no refusal.
- A second opinion on a genuine negative.
- Resuming a refused session, or sending a refused message again in other words.

**It has failed if** it runs an extra worker after most genuine negatives, or an intent reads Negative because every worker
was refused.

## Approaches

| Question              | Considered                                                            | Decided                                                                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How the fallback runs | A mechanism of its own; the last worker of every intent's chain       | **The last worker of the chain** (operator): handoff, start, resume and views are there                                                                                                                                            |
| When it runs          | Always; after every inconclusive or refusal; only where it could help | **Only where it could help** (operator). Always costs a worker after each genuine negative, and since one inconclusive outweighs any number of negatives, a fallback that ran out of time would turn a solid negative inconclusive |
| Who finds a refusal   | The worker's own reason; bit; a review agent                          | **bit where it can see it, else a review agent**, as for the main agent                                                                                                                                                            |

## The design

**Setting.** Goal settings get an optional **Fallback worker**: definition, harness, model, thinking. Its model must be of
another family than the default worker's, checked as the fallback main agent's is. Beside it, the **Worker evaluator**, a
small model. Like the default worker, a change applies to every worker that has not started.

**The label.** When a worker ends without a positive:

1. A provider stop that ended its work: bit labels it refused, and asks no model. This holds with no fallback set, too.
2. Otherwise, where a fallback worker is set, the worker evaluator reads its transcript and answers refused or not, with a
   quote. It has the scope and the constraints, so it can tell "I won't do this" from "your rules forbid this". A refusal
   it finds overrides the reason the worker gave. When unsure it says refused.
3. An evaluator that fails twice leaves the worker's answer standing, marked "not checked".

A worker the operator or the planner stopped, one its goal's pause ended, and one that was cut off are not looked at.

**What a refused worker counts for.** Its Negative or Inconclusive does not count towards the intent's outcome. A positive
always does. What it recorded stays readable. The next worker is told that it was refused, and what it declined.

**When the fallback runs.** Its turn comes after every other worker of the intent, those the operator suggested included.
The first row that fits decides:

| The workers before it                                                                                                            | Fallback    |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| One came back positive, or a constraint ended the chain                                                                          | Not reached |
| One gave a genuine negative                                                                                                      | Skipped     |
| One was refused by a model of the fallback's own family                                                                          | Skipped     |
| One was refused                                                                                                                  | Runs        |
| One failed, could not start, gave no answer, or was inconclusive: out of time, precondition unreachable, triage dismissed, other | Runs        |
| Only: missing account, no identity endpoint, rate-limited, tooling failure, or stopped by the planner                            | Skipped     |

The intent shows it as its last worker from the start, "runs only if needed", and then why it ran or was skipped.

**What its No counts for** (operator, 2026-12-31). The fallback's genuine negative settles the intent as Negative, also where
a worker before it ended inconclusive. For any other worker one inconclusive still outweighs the negatives. A positive an
earlier worker claimed and nobody could check is not settled by it: that intent stays Inconclusive.

**What the fallback gets.** The ordinary worker's task and tools and the usual handoff, and on top who was refused and what
they declined. The scope and the constraints hold for it as for any worker. Its own run is labelled in the same way.

**When everybody was refused.** With no answer left that counts, the intent ends as **stopped**, with who refused and why:
never Negative or Inconclusive. It shows under Needs you, and the planner may ask its question again.

## Left to the builder

Names, tables, exact prompt wording and layout, from existing components.
