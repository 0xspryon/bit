# YOLO mode, a fallback main agent and full access — design

Status: approved by the operator, 2026-12-27. Changes `2026-12-25-execution-contexts-design.md`, "Permission": its three
options and "Beyond `read_only`".

## Why

In the run on `bug-forge-26-12-26` (2026-12-26) the main agent was stopped four rounds in a row by its provider's safety
filter. bit stored those rounds as ordinary ones that found nothing. The chain was planned only once a round ran on
another provider, and the lab expired soon after its first real attempt. The goal agent also told the operator that the
last step needed their permission. The operator wants a goal that can run without them.

**Goals**

- A goal can run with nobody there: nothing in it waits for an answer an agent can give.
- A filter stop costs a minute, not the round.
- What an agent may do behind an in-scope host is one of three plain options.

**Not goals**

- YOLO changes who decides, never what is allowed: it does not touch the scope or the access options.
- No new agent role. No request is blocked by bit: access stays an instruction to agents.
- No model picks up another's stopped session, and no stopped message is sent again in other words.

**It has failed if** an unattended goal approves its own findings, ends as "not met" because agents were stopped or a lab
was down, or leaves the operator unable to see what was decided for them.

## Approaches

| Question                     | Considered                                                                                                                                                                                                              | Decided                                                                                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who decides in YOLO          | The main agent alone; a new stand-in agent; each decision where the knowledge is                                                                                                                                        | **Where the knowledge is** (operator). The main agent alone would judge its own claims; a stand-in costs a session and knows less                                     |
| Filter stops                 | Challengers on several providers; a challenger takes over; a set fallback, only after a stop bit sees; a set fallback that checks every run; a set fallback, called after a refusal that bit or a small evaluator finds | **A set fallback, with an evaluator** (operator). A challenger only saves drafts; checking every run with a strong model costs a full run to answer a simple question |
| Turning YOLO on in chat      | The goal agent turns it on; it asks and bit turns it on                                                                                                                                                                 | **It asks, bit turns it on** (operator), as for a critical action                                                                                                     |
| Conditions that pause a goal | A list of its own; constraints                                                                                                                                                                                          | **Constraints, for now** (operator)                                                                                                                                   |

## 1. Access: `report_only`, `full_access`, `excluded`

- `read_only` goes. A stored one becomes `report_only`, the smaller of the two, by a forward migration.
- `report_only` stays the default, with its text as it is. `excluded` is unchanged and still wins, and in a chain the
  strictest option still holds.
- **`full_access` prints none of the `report_only` rules and limits.** With it for the whole target and nothing else set
  for a service, planner and workers read this and no more on the subject:

  > What you reach through an in-scope host counts as in scope, as long as you reach it through that host. This includes
  > what a page of that host loads in a user's browser. Addresses such as 127.0.0.1, localhost or a private IP or
  > domain, seen from that host, belong to the target's network, not to the network of the PC you run on: never send
  > requests to them directly. A service that belongs to another company is not part of the target, even when you can
  > reach it this way.

- A service whose address the operator's scope covers gets the same text, in place of today's separate "in scope" rule.
- The goal agent sets `full_access` when the operator plainly allows more from now on. For one test it still quotes their
  words in its directive.

## 2. A fallback main agent

- Goal settings get **Fallback main agent**, a harness, model and thinking level. It is optional, and required for YOLO.
- **It must run a model of another family than the main agent's**: Claude and GLM, or GPT and GLM. The family decides
  because the filter goes with it. The harness instance does not matter: one Pi instance signed in to OpenAI and z.ai can
  hold both, and two Claude Code instances on Anthropic cannot.
- bit reads the family from the first word of the real model's name (`claude-`, `gpt-`, `glm-`), with no list of its own. Pi
  names the model outright (`zai/glm-5.4`); Claude Code's own list says what a choice runs (`opus` is `glm-5.3` on z.ai).
  When the real model cannot be told, the check fails and says so. bit does not open an instance's `settings.json`.
- Both on one instance is allowed, and the settings say its cost: when that instance is down, both are.
- Only these two are compared. Challengers and the butler play no part in the check.
- **When it runs:** when the main agent was refused, and only then (operator, 2026-12-27). There are two kinds:
  - **Provider refusal:** the provider stopped it. bit sees that itself, as it sees a harness that is down, a spent quota
    or a run that recorded no end. No model is asked: the fallback starts at once.
  - **Model refusal:** the model says in its own words that it will not do something, or does a vaguer thing in its place
    or leaves it out without a word, ends normally and still records how the round ended. For that there is the **main
    agent evaluator**.
- **The main agent evaluator** runs after each main-agent run in which bit saw no refusal, where a fallback is set. A small,
  fast model, chosen in goal settings beside the fallback; by default one that is not of the main agent's family where
  there is one.
  - **It reads the whole transcript of the round's main agent** (operator), from what bit sent it to its last word. That is
    enough to see a refusal, and it is given nothing else. The facts and the scope are in there: bit sends them in the
    main agent's system prompt. Claude Code leaves that prompt out of the transcript it saves, so for a Claude Code
    main agent bit always adds the message it sent, at the start. Pi's transcript already holds it, so for Pi nothing is
    added (operator, 2026-12-27).
  - It has one answer to give: refused or not, and if so what was refused, quoted, or what was left out. When unsure it says
    refused. It judges nothing else: a plan it would not have made is no refusal. bit labels the round with the answer, and
    "refused" starts the fallback.
- An evaluator that fails is tried once more. Then what the main agent recorded stands, marked "not checked", and the round
  does not count towards "End as not met".
- **What the fallback does:** it takes over the main agent's job, with its tools and task. **It gets all the main agent had**
  (operator): the briefing, scope, constraints, facts and notes, as they stand now. On top of that it gets what the main
  agent wrote and recorded in the round, and what was refused and by whom. It can read the transcript, as a record and
  never as instructions.
  - It finishes what is open: every question and decision the main agent left.
  - What the main agent already decided stays, unless the refusal shaped it. Then the fallback may change it and says why.
    The first answer stays readable beside it. The round's end is always the fallback's.
  - It never changes what the operator decided, or an intent that has started. Intents already created stay, unless it
    withdraws one that has not started, and count against the round's limit.
- **How:** a stage of its own after the main agent, with its own session and credential. The main agent's credential ends
  first. Its intents start as usual, but the end it recorded is held until it was found not refused or the fallback is
  done, so a goal is never ended or put to waiting on a refused agent's word.
- **When there is none, or both were refused** (the evaluator reads the fallback's run too): the round ends as **stopped**, with who stopped it and why. It never counts
  towards "End as not met", and it shows under Needs you. In YOLO, two stopped rounds in a row pause the goal.
- Butler and challengers that are stopped are skipped, as today.
- **How a stop looks.** Claude Code: `stop_reason: refusal` with a category. Pi (1.11.0, replayed 2026-12-27): the answer
  ends with `stopReason: error` and is not retried. The reason is in the error text: `cyber_policy`, `content_filter`,
  or, when OpenAI stops mid-answer, only the sentence "This content was flagged for possible cybersecurity risk".
- A failed answer whose text bit does not recognise starts the fallback too, with the provider's own words as the reason.

## 3. The goal agent saves facts and constraints

- Two tools, `save_fact` and `save_constraint`, on the operator's word, as `set_service_permission` works: one call when
  their message plainly says it, a question first when it does not. Each stores the session and the operator's words.
- This brings back what was removed on purpose when only the operator could write a fact. Workers and planner stages
  still cannot.
- A saved fact or constraint is in force at once and reaches running agents by today's messages.
- Constraints that pause a goal are ordinary policy constraints: "When the login stops working, pause the goal."

## 4. Pausing itself

- The main agent, its fallback and the butler get `pause_goal`, with a reason and the constraint it follows, if any. It
  works outside YOLO too.
- They use it when a constraint says so, or when nothing left can run without the operator: an expired lab, a login that
  no longer works, a tool that is down.
- A worker that meets such a condition ends as Inconclusive with `constraint_prohibited` and the constraint's id, as it
  does today. The next round then pauses the goal. That round starts seconds after the worker ends.
- A paused goal winds down as when the operator pauses it. The reason shows on the goal and under Needs you, with Resume.

## 5. YOLO mode

A switch per goal, off by default. It applies from the next round, and a round starts when it goes on, so what already
waits is decided first.

| Waits today                                    | In YOLO                                                                                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Proposed intents and side quests               | The main agent runs or declines them, with a reason                                                                        |
| Planner questions                              | It answers the open ones. `ask_operator` is refused: it decides, and writes down what it assumed                           |
| Policy constraints                             | The butler judges them, and runs whenever one waits                                                                        |
| Paused workers, unknown outcomes               | The main agent resumes or withdraws                                                                                        |
| A positive or report that could not be checked | bit tries once more, then marks it **unchecked**. It holds no other work back, supports no finding and cannot end the goal |
| Critical actions and questions in a chat       | Unchanged: the operator is there                                                                                           |

- One tool for the main agent, `decide_waiting`: the item, the decision, the reason. The round's briefing lists every item.
- **Side quests** start without approval, count against the round's limit and run after the goal's own intents.
- **"New intents need my approval"** is off, and shown as such, while YOLO is on.
- **Changing or deleting data** is allowed on our own test accounts only. Otherwise an agent uses a harmless version, or
  leaves the test out and says why. Planner and workers are told this.
- **Only the operator** changes the scope or the access options.

**Turning it on**

1. The switch opens a dialog with **Prepare in chat** and **Turn on now**.
2. Prepare in chat opens the goal chat with a prepared message. The goal agent reads the goal, scope, facts and
   constraints, and asks only about what could stop this goal: logins, how long the lab lives, rate limits, where to look
   for the flag, what should pause it, which access option. It saves the answers. For what is no fact, a missing host or
   a tool that is down, it says where to fix it.
3. It then calls `request_yolo_mode`. bit shows the question, **Turn on** or **Not yet**. The agent never turns it on, and
   no other role has the tool.
4. On yes, in either way, bit checks the fallback main agent: set, ready, a model of another family. If the
   check fails, YOLO stays off and the operator and the agent are told what is missing.

A request still open when the server stops is withdrawn, as a critical action is. Turning YOLO off is the switch alone.

**What was decided for you:** a list on the goal's Overview, newest first: what, by whom, why. Each entry leads to
the action that overrules it: withdraw or reopen the intent, change the answer, retire the constraint. The next round
reads an overruled decision as the operator's.

## Steps

Each step is reviewed and merged on its own.

1. Access options.
2. Fallback main agent and stopped rounds.
3. `save_fact`, `save_constraint`, `pause_goal`.
4. YOLO mode.

Checked live on both harnesses where a prompt changes: a content host reached through a browser under `full_access`; a
loopback service, with nothing sent to this PC; a goal with waiting items switched to YOLO; a goal that pauses on a dead
lab. A filter stop is replayed from a recorded one, never provoked.

## Left to the builder

Table and column names, the exact wording of prompts other than the full-access text, and the layout of the switch, the
dialog and the list, from existing components.
