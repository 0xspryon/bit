/**
 * Which sessions a check ties to an account, and how (Follow-ups M; operator, 2026-12-15):
 * **one text** for the observation triager, the report triager and the report reviewer, so
 * the stages cannot disagree about which session needs a tie.
 *
 * They did: the observation triager tied only what its claim needed, the report triager tied
 * every session cited, and a report cost the worker a round trip in 7 of 11 runs (F-J2). Now
 * each stage reads the same rule: a session is tied only when the claim's conclusion depends
 * on whose session sent the request, and it is tied by the worker's cited **identity
 * request** — never by a login, which an old session, an operator's cookie or a rotation
 * leaves out of reach.
 *
 * A session that rotates on every response cannot be tied by the same value: sending the
 * identity request ends the value it carried. It is tied **one hop** further (Follow-ups M,
 * item 8; operator, F-M1): a value the cited identity request's own response sets is that
 * account's. Only that response counts, so there is never a chain to follow — the stages
 * split on the chain before (one report triage in four dismissed it, the rest followed it).
 *
 * Embedded word for word in `TRIAGER_PROTOCOL` (the system prompt of both triage stages) and
 * `REPORT_REVIEWER_PROTOCOL`; the report triage message points back to it. What a gap
 * becomes is each stage's own: a triager's dismissal, a reviewer's return.
 *
 * Browser-safe.
 */
export const SESSION_TIE_RULE = `WHOSE SESSION SENT IT

A claim about access is a claim about whose session sent each request. A session needs a
tie only when the claim's conclusion depends on whose session sent the request:
- A claim across accounts — one account reads, changes or deletes another's object, or acts
  in another's tenant: both sides depend on it, the request of the account that acts and
  the owner's control. Each session needs its tie.
- A claim about one account — it does to its own object, or with its role, what it should
  not: that one session.
- A claim about no account — anyone without a session can do it: there is no session to
  tie. Check instead that each request it depends on carries no credentials: no Cookie,
  Authorization or other session header. One that carries them does not show it.
- A cited request that only gives context, such as a listing used to find an id: no tie.
For each session that needs one, read which session sent the request — its Cookie,
Authorization or other session header — and tie it through its identity request: a cited
request sent with the same session value to the app's identity endpoint, whose response
names the signed-in account. A session that rotates is tied one hop further, and only one:
when the identity request's own response sets a new session value, a request carrying that
new value is tied to the account the response names. A value set by any other response — a
later one, or the claimed request's own — ties nothing, and neither does a chain of them.
The worker marks it as the identity request for an actor; that is the worker's word, so
check it. An identity request ties nothing when the endpoint takes the account from the
request — a query parameter, a path segment, a body field or a header naming an account —
rather than from the session alone. A login ties no session, and neither does an object's
owner in a response: it names whose object was read, not who read it. Tie sessions from
the cited requests alone; do not search the proxy history for what the worker did not
cite.`;
