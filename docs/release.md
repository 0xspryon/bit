# Releasing and running bit

A release is one file, `releases/bit-<version>.tgz`, that `bun add -g` installs as the
`bit` command. bit then runs in the background as a user service, from its own folder
(`~/.bit`), on its own port (9292), with the web app served by the server itself.

## Building a release

From a clean checkout of merged develop:

```sh
bun run release 1.2.0
```

It refuses a dirty tree, a version that is not semver, and a version whose tag exists.
Then it builds the web app, bundles the CLI and the server with the version stamped in,
packs the package, and **smoke-tests it**: it installs it into a throwaway Bun prefix, runs
`bit serve` on a throwaway folder, and checks that health reports the version and that `/`
is the web app. Only a package that passed lands in `releases/`, beside its `.sha256` and
`bit-<version>.md` (the commit and the log since the previous `bit-v*` tag). The commit is
tagged `bit-v<version>` locally; nothing is pushed.

`BIT_RELEASE_WORK` moves the work folder (default: `bit-release-work/<version>` beside the
repository), and `BIT_RELEASE_SMOKE_PORT` fixes the smoke test's port.

## Installing

```sh
bun add -g releases/bit-1.2.0.tgz
bit start
```

The first `bit start` writes `~/.bit/bit.env`: every setting, commented out. It then starts
the service and prints the URL and **the generated browser password, once**. That password
is not kept anywhere in plaintext. To choose your own, run `BIT_PASSWORD=… bit start`, or
put `BIT_PASSWORD` in `bit.env`. Either way it becomes the stored password, and later
starts without it keep it.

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

Every command takes `--config-dir <path>` (else `$BIT_CONFIG_DIR`, else `~/.bit`). Each
config folder is its own installation with its own service, `bit-<hash of the folder>`.

### `bit.env`

The service does not inherit your shell's bit settings. It does inherit everything else,
so harness logins and `PATH` work "as if you launched it". bit's own settings come from
`bit.env` and the defaults only. A stray `PORT` or `HUNT_ROOT` in your shell cannot move
the release, and Claude Code's session variables (`CLAUDECODE`, `CLAUDE_CODE_*`) are never
passed on. A malformed value is refused by `bit start` with the server's own sentence,
before anything starts.

The server listens on `127.0.0.1` only.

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
wrote. `bit logs` shows the sentence and names the newest backup. A target whose own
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

A database written by a newer bit than the one installed is refused at startup by name.
Restore the backup taken before that version, or upgrade.

## Development and tests

From source, nothing falls back to `~/.bit`. The server refuses to start without
`BIT_CONFIG_DIR`, and the CLI refuses without `--config-dir` or `BIT_CONFIG_DIR`.
`bun run dev` sets the dev folder, `apps/server/.runtime/hunt`, and port 3000.

**A test, recipe or live check never touches `~/.bit` or the real Bun global prefix.**
Install into `BUN_INSTALL=<throwaway folder>`, run every `bit` command with
`--config-dir <throwaway>`, and stop only the `bit-<hash>` units you started, by name.
