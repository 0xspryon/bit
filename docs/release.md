# Releasing and running bit

A release is one file, `releases/bit-<version>.tgz`, that `bun add -g` installs as the
`bit` command. bit then runs in the background as a user service, from its own folder
(`~/.bit`), on its own port (9292), with the web app served by the server itself.

## Building a release

From a clean checkout of merged develop:

```sh
cd /run/media/hbt/work/bit
systemd-run --user --scope -q -p MemoryMax=2G -p MemorySwapMax=0 timeout 1800 bun run release 0.1.0
```

It refuses a dirty tree, a checkout not on develop, a version that is not semver, a version
whose tag exists, and one whose `release/<version>` branch exists here or on origin. Then it
builds the web app, bundles the CLI and the server with the version stamped in, packs the
package, and **smoke-tests it**: it installs it into a throwaway Bun prefix, runs
`bit serve` on a throwaway folder, and checks that health reports the version and that `/`
is the web app. Only a package that passed lands in `releases/`, beside its `.sha256`.

Then it records the release in git:

1. It cuts the branch `release/<version>` from develop, with one commit, `release: bit <version>`.
   That commit writes the version into the root `package.json` and adds a section to
   `CHANGELOG.md`, newest first: develop's own history (its merges and direct commits)
   since the previous `bit-v*` tag, or its last 50 changes for the first release.
2. It tags that commit `bit-v<version>`. The tag stays local.
3. It fast-forwards develop to that commit, so develop carries the version and the changelog
   and the next release adds to them. develop itself is not pushed.
4. It writes `releases/bit-<version>.md` (the commit and the log since the previous tag).
5. It pushes `release/<version>` to origin. If the push fails, everything above is kept and it
   prints the `git push -u origin release/<version>` to run.

`BIT_RELEASE_WORK` moves the work folder (default: `bit-release-work/<version>` beside the
repository), and `BIT_RELEASE_SMOKE_PORT` fixes the smoke test's port.

## Installing

```sh
bun add -g "$PWD/releases/bit-1.2.0.tgz"
bit start
```

Give `bun add -g` an absolute path. Bun 1.4.3 refuses a relative one
(`Invalid dependency name "./releases/…"`).
`bun run release` prints the exact command. `bit upgrade` takes a relative path: it
resolves it itself.

The first `bit start` writes `~/.bit/bit.env`: every setting, commented out. It then starts
the service and prints the URL and **the generated browser password, once**. That password
is not kept anywhere in plaintext. To choose your own, run `BIT_PASSWORD=… bit start`, or
put `BIT_PASSWORD` in `bit.env`. Either way it becomes the stored password, and later
starts without it keep it.

`bit start` never puts the password into the service's environment, which systemd would
keep for the unit's lifetime. It writes it to `password-to-store` in the config folder
(0600), and the server deletes that file once it has stored the hash. A start that fails
deletes it and says the password was not stored. If a `bit start` without a password finds
the file left over, it refuses and names it. Then either set the password again or delete
the file to keep the stored one.

**Staying signed in.** A browser that signs in stays signed in across a closed tab, a new
tab, `bit stop`/`bit start` and `bit upgrade`. The server keeps each session in
`control.sqlite` (only a hash of its token, never the token) and the browser keeps the
token in `localStorage`. A session ends after 30 days without use, 90 days after sign-in
in any case, when you press **Sign out** in the title bar (on the server too, so the token
stops working everywhere), or when the password changes: storing a new password signs
every browser out. Starting with the same `BIT_PASSWORD` as the stored one changes nothing.
`bit restore` also ends the sessions the backup held, so every browser signs in again
after a restore.

The server reads `BIT_PASSWORD` only as it starts. `BIT_PASSWORD=… bit start` while bit is
already running is refused, says the password was not applied, and exits 1: run `bit stop`,
then `BIT_PASSWORD=… bit start`.

| Command                          | What it does                                                   |
| -------------------------------- | -------------------------------------------------------------- |
| `bit start`                      | start the service; prints the URL (and the first password)     |
| `bit stop [--yes]`               | stop it; asks first when goals or agent processes are running  |
| `bit status`                     | running or not, version, URL, folders, uptime, the last backup |
| `bit logs [-f]`                  | the service's journal                                          |
| `bit open`                       | open the web app in the browser                                |
| `bit backup`                     | back up every database now                                     |
| `bit restore <backup> [--yes]`   | put a backup back (the server must be stopped)                 |
| `bit upgrade <file.tgz> [--yes]` | stop, `bun add -g` the package, start                          |

Every command takes `--config-dir <path>` (else `$BIT_CONFIG_DIR`, else `~/.bit`). A
relative folder is relative to the shell's folder, and `~/…` is under your home. Each
config folder is its own installation with its own service, `bit-<hash of the folder>`.

Answering no to a prompt (`stop`, `restore`, `upgrade`) exits with status 1: nothing was
done. A refusal also exits 1.

`bit start` waits up to a minute for the server to answer. If the service exits first, it
reports at once with the exit status and the end of the log. If systemd was restarting
it, those restarts are stopped. The log lines shown are this start's only, never an
earlier run's. If the minute passes while the service is still starting, `bit start` says
so and leaves it running; a password you set is then still waiting in `password-to-store`,
and the server stores it, replacing the stored one, if it comes up.

### `bit.env`

The service does not inherit your shell's bit settings. It does inherit everything else,
so harness logins and `PATH` work "as if you launched it". bit's own settings come from
`bit.env` and the defaults only. A stray `PORT` or `HUNT_ROOT` in your shell cannot move
the release. Two kinds of variables describe another process rather than your settings, and
they are never passed on:

- a parent Claude Code session's markers, by name: `CLAUDECODE`, `CLAUDE_AGENT_SDK_VERSION`,
  `CLAUDE_EFFORT`, `CLAUDE_PID`, `AI_AGENT`, `CLAUDE_CODE_ENTRYPOINT`,
  `CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ATTENDED`,
  `CLAUDE_CODE_PERSONS_COREDUMP_FILTER`, `CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS`,
  `CLAUDE_CODE_SSE_PORT`, and every `CLAUDE_CODE_CHILD_*` and `CLAUDE_CODE_MESSAGING_*`;
  and the T3 Code host's (`T3CODE_*`);
- systemd's per-unit variables (`INVOCATION_ID`, `JOURNAL_STREAM`, `MEMORY_PRESSURE_*` and
  the rest that `systemd.exec(5)` lists).

Logins are passed on, so a release started from a shell sees the same ones a source run
started there does: `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`, and Claude Code's login and
provider switches `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`,
`CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_SKIP_BEDROCK_AUTH` and `CLAUDE_CODE_SKIP_VERTEX_AUTH`.
Any other `CLAUDE_CODE_*` variable you export is passed on too; only the markers above are
dropped.

A malformed value is refused with the server's own sentence and the `bit.env` line that
set it: by `bit start` before anything starts ("bit did not start"), and by every other
command before it does anything ("nothing was done").

**Paths in `bit.env`** (`HUNT_ROOT`, `WORKSPACE_ROOT`, `HARNESS_INSTANCES`) mean the same
folder from every shell. A relative path is under the config folder, so `HUNT_ROOT=targets`
is `~/.bit/targets`. A leading `~/` is your home. `bit status` shows the resolved folder.

### Opening bit from another computer (`BIT_HOST`)

By default the server listens on `127.0.0.1` only, and nothing else on the network can
reach it. To open bit from a tablet on the same network, set `BIT_HOST` in `bit.env` and
restart:

```sh
echo 'BIT_HOST=0.0.0.0' >> ~/.bit/bit.env
bit stop && bit start
```

- `0.0.0.0` listens on every IPv4 interface, `::` on every interface (IPv6 too). Every
  interface includes a VPN's (ZeroTier, WireGuard, Tailscale), not only the home network:
  `bit start` lists each address it can be reached on.
- A single address, such as `192.168.1.20`, listens on that one interface and on
  `127.0.0.1` beside it. To reach bit from the home network and nowhere else, give the
  address this machine has there.
- Only an IP address is accepted. A name such as `localhost` or the machine's hostname is
  refused, before anything starts. The setting is `BIT_HOST`, not `HOST`: zsh sets `HOST`
  to the machine's name in every shell.
- `bit start`, `bit status` and `bit open` print the network address(es) to open, such as
  `http://192.168.1.20:9292`. They ask the running server what it actually bound, over
  loopback, so after an edit to `bit.env` they still describe the running server, and say
  that the edit applies at the next start. `bit start` checks that the port is free on
  every address the server will bind.
- **A single address must be on this machine when bit starts, or bit serves loopback only
  until it is.** If Wi-Fi is not up yet, or the network handed this machine a different
  address, the server still starts on `127.0.0.1` (agents and this machine's browser keep
  working), says so in one sentence in its log, in `bit start` and in `bit status`, and
  tries the address again every 30 seconds: when it comes back, bit answers on it without
  a restart. An address that changed for good is never served until `BIT_HOST` names the
  new one. **So give this machine a fixed address on the home network:** a DHCP
  reservation in the router for its MAC address, or a static address. `0.0.0.0` avoids the
  question but also opens bit on every VPN interface (above).

**What the network reaches:** the web app, the browser API (after signing in with the
server password) and `/api/v1/health`. **What it does not:** every route an agent calls.
The MCP endpoints answer only peers on this machine, whatever `BIT_HOST` says; a peer on the
network gets `404` before the route runs. The network reaches only the routes bit
registers as the browser's — the browser contract (`BitApi`), the web app's one route and
health — so any route added later, under `/api` or not, is refused to the network unless
it is registered with them. The decision is made on the route the server's own router
matches for the request, so no spelling of a path (`%61pi`, mixed case, `%2F`, `..`) reaches
a different route than the one checked. The URLs bit hands its agents stay
`http://127.0.0.1:<port>/…`.

**It is plain HTTP.** The page, the server password and the session token cross the network
unencrypted. Turn it on only on a network you trust, and unset `BIT_HOST` again when you no
longer need it. A page opened from a network address is not a secure context for the
browser; bit's Copy buttons fall back to a plain selection copy there.

### Error reporting (`BIT_ERROR_DSN`)

bit can send what goes wrong to a Sentry-protocol server, such as your Rustrak. Put the
project's DSN in `bit.env` and restart:

```sh
echo 'BIT_ERROR_DSN=https://<key>@errors.example.com/<project>' >> ~/.bit/bit.env
bit stop && bit start
```

Unset (the default), nothing is reported and no reporting code is loaded or started, on the
server or in the browser: the SDKs are loaded only when a DSN is set. Only `bit.env` should set it: a source run, a test or an agent's server then
never reports.

- **What is sent.** Every server log at Warning or above that carries a failure, with its
  whole cause, message, annotations (target, goal, attempt…) and spans; uncaught errors; a
  request that ends in a 5xx, tagged with its method and path; a harness's own failures,
  tagged `source: harness` and the instance; and errors in the web app. Each string is cut
  at 200 KB. The process environment is never attached.
- **Release and environment.** Events carry `bit@<version>`. They are filed under
  `release` (a source run says `development`); set `BIT_ERROR_ENVIRONMENT` to file them
  elsewhere, for example `test` for a trial install.
- **The DSN stays with bit.** The server reads it once and removes it from its environment,
  so the agents it starts never have it. The web app gets it only after signing in, and
  sends through bit itself (`/api/v1/errors`): the server checks the browser's session and
  that the envelope is for this DSN, and forwards it. A signed-out browser sends nothing.
- **When the reporting server is down or refuses a report,** nothing in bit fails or slows
  down. `bit logs` shows one line, `bit: an error report could not be sent …`, at most
  every 10 minutes; it goes to the console only, never to the reporter, so a failed send
  never reports itself.
- **The goal loop is a cron monitor, `goal-loop`.** Once per 10 minutes the server checks
  in: `ok`, or `error` if a goal-loop tick failed in that window. Rustrak creates the monitor
  from the first check-in. A missed check-in means the loop stopped: bit crashed, hung or
  was stopped. A stop does not send the unfinished window. **Mute the `goal-loop` monitor
  in Rustrak whenever bit is meant to be off** (`bit stop`, an upgrade, the machine
  suspended), or each of those reads as an outage.

## Upgrading

```sh
bit upgrade releases/bit-1.3.0.tgz
```

When the new version would migrate any database, it first copies **every** database
(`control.sqlite` and each target's `hunt.sqlite`) into
`~/.bit/backups/<time>-v<from-version>/`, with a `manifest.json`. That happens once per
from→to pair, so a restart loop does not fill the disk. Pruning keeps the five newest
backups of each kind and the newest backup of every from-version.

When an upgrade cannot proceed, bit exits with **status 3**, and the service does not
restart on it. That happens when the backup cannot be taken (nothing was migrated), when
`control.sqlite` does not migrate, or when the folder holds data another build of bit
wrote. It also happens when bit cannot even read a database to tell whether a migration is
due, and it then says that rather than that a backup failed. SQLite needs to write in a
database's folder even to read it, so a target folder made read-only is the usual cause. `bit logs` shows the sentence and names the newest backup. A target whose own
database does not migrate is refused by name, and the others are served.

## Restoring

```sh
bit stop
bit restore 20261218T101500Z-v1.2.0
```

Before you confirm, it shows when the backup was taken, which databases were written since,
and which version the data is from. Those writes include agent sessions, findings and
targets created since, and the restored databases will not know about them. The current
databases are moved, not deleted, into `backups/<time>-before-restore/`. If the installed
version is newer than the backup's data, the next start migrates the restored data forward
again and takes a fresh backup first. To go back to the old version instead, run
`bit upgrade` with its package after the restore.

A bare name such as the one above is a folder under `<config folder>/backups/`. Anything with
a `/` is a path. Every spelling of a backup, including a path through a symlink, is
described and confirmed the same way. A backup of another config folder is refused before
anything about it is shown.

A database written by a newer bit than the one installed is refused at startup by name.
The sentence leads with the newest backup and its `bit restore` line. Restore the backup
taken before that version, or upgrade.

## Development and tests

From source, nothing falls back to `~/.bit`. The server refuses to start without
`BIT_CONFIG_DIR`, and the CLI refuses without `--config-dir` or `BIT_CONFIG_DIR`.
`bun run dev` sets the dev folder, `apps/server/.runtime/hunt`, and port 3000. Vite started
on its own also proxies to port 3000 when `PORT` is unset, never to the release's 9292.

**A source run refuses an installed bit's folder.** A config folder that holds a `version`
file belongs to a release, and a server, `bit` command or the scope fixture
(`apps/server/src/fixture/scopeFixture.ts`) run from source refuses it by name. A release
uses its own folder: the refusal is for source runs only.
This covers an exported `BIT_CONFIG_DIR=~/.bit` reaching a test, `bun run dev` or a script.
Only a release writes `version`. A restore writes it too, but only when the backup came from
a release.

**`HUNT_ROOT` alone in `bun run dev`** is the old one-root layout. It becomes
`BIT_CONFIG_DIR`, and the targets go under its `targets/`. So `HUNT_ROOT=/tmp/uat/hunt bun run dev`
keeps the recipe's control data and targets together in `/tmp/uat/hunt`, away from the dev
folder. A lone new-style `HUNT_ROOT=/x/targets` therefore gives `/x/targets` as the config
folder, with targets in `/x/targets/targets`. That is safe but surprising, so set both
(`BIT_CONFIG_DIR=/x HUNT_ROOT=/x/targets`) when you mean the split layout. A relative
`BIT_CONFIG_DIR` or lone `HUNT_ROOT` is relative to the shell's folder.

**A test, recipe or live check never touches `~/.bit` or the real Bun global prefix.**
Install into `BUN_INSTALL=<throwaway folder>`, run every `bit` command with
`--config-dir <throwaway>`, and stop only the `bit-<hash>` units you started, by name.
