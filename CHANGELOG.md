# Changelog

Each release of bit, newest first. `bun run release` writes it.

## 0.0.2 (2026-12-23)

Since bit-v0.0.1:

- Merge ptree-guide (round ptree: workers place each observation on the surface tree — a required node on record_observation, the placement receipt, move_observation, migration 0061; the placement guide on a session's first record_observation, re-armed on compaction; review 1 Pass with its two test gaps closed) onto develop fd80bb18 (a2b59f7e)
- Merge sdk-bump (Claude Agent SDK 0.3.356) onto develop (fd80bb18)
- Merge obev-fix (obev review 1: Event log rows keep their goal under a Kind filter, fold below a 1000 px list, the label test sees any prefix, the triage card says being checked while a run is open) onto develop 87607054 (9a7e5c67)
- Merge obev (the Observations page and the Event log: target-wide observation and event reads with server-side filters and paging, the five triage states, live refresh and an N-new-events pill; Evidence and Workers leave the rail) onto develop 6143646a (87607054)
- fix(web): the Assets scope lists, Add bar and importer strip run the column's full width (6143646a)
- docs(release): install a release with an absolute path; bun add -g refuses a relative one (3d61287a)

## 0.0.1 (2026-12-21)

Since bit-v0.0.0:

- feat(release): cut release/<version> from develop with the version in package.json and a CHANGELOG.md section, then push that branch (c70ffbb9)
