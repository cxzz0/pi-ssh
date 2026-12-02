> **Fork note.** This is a clone of
> [`github.com/HCAHOI/pi-ssh`](https://github.com/HCAHOI/pi-ssh),
> maintained here with fixes for issues encountered in real use.
> To enable the changes here, install this fork instead of the original.

# SSH Remote Execution Extension

Edit locally, test/run remotely. Adds `ssh_*` tools
(read/write/edit/secret_write/grep/find/ls/bash/process/push/pull/sync/tunnel)
that operate on an active SSH remote while the built-in
`read`/`write`/`edit`/`bash` stay local.

Zero third-party runtime dependencies — a single `index.ts` over node builtins
and pi's bundled core packages, sharing one OpenSSH ControlMaster connection.

## Install

```bash
pi install git:github.com/cxzz0/pi-ssh
# or try it for one run without installing:
pi -e git:github.com/cxzz0/pi-ssh
```

## Quickstart

The loop is: edit locally, sync, run remotely, pull back results.

```
/ssh user@host:/abs/work          # connect; this becomes the remote cwd
ssh_bash command="git rev-parse HEAD && python3 -m pytest tests/ -x -q"
```

Commands already run in the remote cwd — never prepend `cd`; pass the `cwd`
param only to run elsewhere. Keep `ssh_bash` short: anything over a couple
of minutes belongs in `ssh_process`, which survives disconnects and notifies
on completion.

```
ssh_push localPath=options/train.toml remotePath=options/      # one file up
ssh_push dryRun=true                                            # preview a big sync
ssh_bash command="python3 train.py --config options/train.toml"
ssh_process start command="python3 train.py --config options/train.toml"
ssh_pull remotePath=results/metrics.json localPath=results/metrics.json
```

Single files keep their paths both ways: `remotePath` / `localPath` may be a
file (rename works) or a directory (trailing `/`), and missing parents are
created. `ssh_push` respects `.gitignore`. Details in the sections below.

Connections require `bash` on the remote and use SSH keys by default. Interactive
Pi can unlock encrypted private keys in a local masked prompt. Headless/RPC
mode requires non-interactive key authentication. Interactive users can opt in
to [password login](#optional-password-login). `python3` on the remote enables
the efficient in-place `ssh_edit`.

### Windows clients

Run pi directly in PowerShell or Windows Terminal. On Windows, pi-ssh prefers
`%SystemRoot%\System32\OpenSSH\ssh.exe` when installed, so Git for Windows's
SSH cannot accidentally replace the Windows client through PATH ordering.
Otherwise it falls back to `ssh` on PATH. The remote is still a POSIX host with
bash, not a Windows SSH server. Windows identity paths and quoted spaces are
supported:

```text
/ssh -i "C:\Users\Alice Smith\.ssh\id_ed25519" user@host:/work
```

- Native Windows OpenSSH does not support ControlMaster multiplexing. On
  Windows, commands use independent SSH sessions, never ControlMaster,
  ControlPath, ControlPersist or `ssh -O`. Fresh reconnects still restore
  process/monitor state and saved tunnels; each new command authenticates again.
- Tunnels use dedicated `ssh -N -L` processes bound to `127.0.0.1`, terminated
  on close/disconnect. Unix clients keep the shared ControlMaster behavior.
- Push/pull/sync use `tar.exe` over SSH rather than requiring a Windows rsync
  installation. Install Git for Windows and have `git.exe` available. pi-ssh
  prefers `%SystemRoot%\System32\tar.exe` over Git's tar, which treats drive
  letters such as `C:` as remote hosts; if system tar is absent, `tar` on PATH
  must accept Windows paths. The remote needs tar. Git evaluates nested
  `.gitignore` rules for pushes, including outside a Git repository, without changing the
  workspace. Transfers send whole archives rather than rsync deltas.
- Native tar transfers support file renaming, binary data, exclusions and
  dry-run. `delete:true` is rejected explicitly rather than silently ignoring
  deletion; use pi inside WSL with rsync for deleting mirror syncs. Extracting
  Unix symlinks on Windows may require Developer Mode/elevated permissions.
- `/ssh doctor` reports the selected SSH executable, default config path and
  non-interactive authentication requirements rather than probing Unix sockets.
  When connected, it also uses `ssh -G` to show the resolved host/user and
  identity paths without reading private keys. `python3` on the remote is
  required for `ssh_find`, `ssh_ls`, and the grep fallback when ripgrep is unavailable.

#### Encrypted private keys and the Windows agent

Host aliases such as `/ssh svr` use the selected client's normal SSH config
(on Windows OpenSSH, `%USERPROFILE%\.ssh\config`); `IdentityFile` supports
Windows paths. No separate pi key configuration is needed.

In **interactive Pi (TUI)**, connect normally with `/ssh svr` or `ssh_connect`.
If OpenSSH needs a key passphrase, pi-ssh opens a local **masked input**. Enter
the passphrase there; Enter submits, Escape cancels, and Ctrl+U clears it. A
wrong passphrase can be retried up to three times per key. No administrator
privileges, `ssh-add` command or Windows `ssh-agent` service are required.

The passphrase is cached **only in process memory for the active connection**.
A local, authenticated `SSH_ASKPASS` pipe supplies it to subsequent Windows
SSH sessions, including commands, transfers, polling, sync and tunnels. A hard
reconnect with the same host/options reuses the memory cache. Disconnect,
switching targets, failed connection setup, `/reload` and session shutdown
release the cache and helper resources. Helper scripts contain no credentials;
the passphrase is not put in command arguments, environment variables, profiles,
plaintext files, notifications or tool results. It is never sent to the model.
Background operations use only the existing cache and never open dialogs.

This flow answers **private-key passphrase prompts only**. It does not enable
server passwords, keyboard-interactive authentication or automatic host-key
confirmation. Without a local TUI (print/JSON/RPC mode), connections retain
`BatchMode=yes` and require an already unlocked agent key. Never supply a key
passphrase through chat, `ssh_connect` parameters or `--env`.

#### Optional agent setup for headless/RPC use

Windows OpenSSH, Git for Windows SSH and WSL SSH can use different agents and
keys, so a successful WSL connection does not prove that the Windows key is
unlocked. For Windows OpenSSH headless connections, enable and start the agent
once in an **administrator PowerShell** (this changes the Windows service configuration):

```powershell
Set-Service -Name ssh-agent -StartupType Automatic
Start-Service ssh-agent
```

Then run these in your normal PowerShell, entering the key's passphrase only
at the local `ssh-add` prompt, never in a pi chat or tool argument:

```powershell
& "$env:WINDIR\System32\OpenSSH\ssh-add.exe" "$env:USERPROFILE\.ssh\id_ed25519"
& "$env:WINDIR\System32\OpenSSH\ssh-add.exe" -l
& "$env:WINDIR\System32\OpenSSH\ssh.exe" -o BatchMode=yes -o ClearAllForwardings=yes svr true
```

Replace the key and host alias as needed. Once the non-interactive check
succeeds, headless connections can use that agent too. If authentication still fails, check the resolved
`IdentityFile` and `IdentityAgent` with the same client's `ssh -G svr`.

To deliberately use a different SSH client (for example, Git SSH with its
own agent), set an executable path before starting pi, then restart pi if it
was already running. Do not include arguments or shell quoting in the value:

```powershell
$env:PI_SSH_EXECUTABLE = "C:\Program Files\Git\usr\bin\ssh.exe"
```

`PI_SSH_EXECUTABLE` is honored on every platform for commands, tunnels and
transfers. Agent configuration must match the selected client. Windows
continues to use independent sessions even when an alternate client is selected.

### Tools and prompt footprint

When disconnected, only `ssh_connect` and `ssh_status` stay active. Connecting
restores the previous SSH tool selection. If Pi resumed a session with no SSH
operations selected, a successful connect selects the registered SSH tools.
Local tools and tools excluded from registration are unaffected.

If Pi shows a connection but `ssh_bash` is missing, `ssh_status` reports whether
it is registered and selected. Call `ssh_status` with `restoreTools: true` once
to reselect registered SSH tools without reconnecting. If Pi selects it but
omits its direct declaration (for example, Codemode-only mode), use
`tools.ssh_bash` through Codemode, or report the missing tool rather than
retrying the connection or running the command locally.

Local `find`/`grep` and `fffind`/`ffgrep` are never replaced or redirected.
Use `ssh_find`/`ssh_grep` for remote searches: path globs support zero-depth
`**` matches, and the Python/grep fallback honors glob and Git ignore rules
even when searching a repository subdirectory or Git worktree.

## Connect

```
/ssh -i /path/key.pem root@host:/abs/work        # connect, set remote cwd
/ssh root@host                                    # use remote pwd as cwd
/ssh --shell bash root@host                       # force bash -lc instead of auto shell detection
/ssh --fresh root@host                            # hard reconnect: fresh login session
/ssh reconnect                                    # hard reconnect the current target
/ssh status                                       # print current connection status
/ssh settings                                     # open dashboard settings
/ssh doctor                                       # diagnose local SSH mux config and pi sockets
/ssh cd subdir/or/abs/path                        # move remote cwd (no reconnect)
/ssh profiles                                     # list saved profiles
/ssh off                                          # disconnect
/ssh                                              # open the interactive dashboard
```

`--fresh` / `--hard` keeps multiplexing enabled but closes the current pi-owned
ControlMaster first, removes its socket, then creates a new SSH login session.
Use it after login-time state changes such as adding the user to `docker`, `kvm`,
`render`, etc., changing PAM limits, or refreshing login environment. Agent tools
can request the same behavior with `ssh_connect { target, fresh: true }`.
The extension intentionally rejects `--no-controlmaster` / `-o ControlMaster=…`
because tunnels, process polling, sync, and low-latency commands rely on its
managed mux; hard reconnect refreshes login state without disabling muxing. pi
uses a private random `ControlPath` per active connection; if a manual shell
`ssh` is stale, close that separate master with `ssh -O exit <host>`.

By default, pi detects the remote login shell. For zsh users it starts `zsh -ilc`
only to load login/interactive startup files, then `exec`s bash to run the actual
command, so `ssh_bash` still has bash parsing semantics while inheriting zsh-set
PATH/env. Use `--shell bash` as an escape hatch when remote zsh startup is noisy
or slow, or `--shell zsh` to force the zsh bootstrap. Remote paths beginning with
`~` resolve against the detected remote home.

If you edit files that affect login-time environment (`~/.zshrc`, `~/.profile`,
`.ssh/environment`, `/etc/profile.d/*`, etc.), `ssh_write`, `ssh_secret_write`,
and `ssh_edit` mark the connection as `env stale` and append a reconnect hint.
Run `/ssh reconnect` or `ssh_connect fresh:true` after the edit to refresh pi's
login session. This is separate from any ControlMaster socket your own terminal
`ssh` may hold.

`/ssh doctor` is read-only diagnostics for that boundary. It reports global
`Host *` ControlMaster settings in `~/.ssh/config`, explains that terminal ssh
masters are independent of pi's private `/tmp/pi-ssh-*.sock` sockets, runs
`ssh -G` to show the resolved terminal `ControlPath`, checks whether that
user-side master and pi's private sockets are live/dead, prints the exact
`ssh -O exit ...` command to refresh the terminal master, and shows the current
shell/env-stale state. It never edits config and never closes sockets.

### Optional password login

Account-password login is off by default. Open `/ssh` and press `s` for
**Settings**, then press Enter to turn **Password login** on. `/ssh settings`
opens the same page directly. The choice takes effect immediately and is saved
in `~/.pi/ssh-settings.json`; the file stores the switch, not the password.

With the switch on, enter `/ssh user@192.0.2.10` as usual. For a direct
connection, Pi tries keys first and opens the masked password prompt if keys
are not accepted and the server offers password authentication. To skip keys,
use `/ssh --password user@192.0.2.10` or choose **connect with a password…**
from the dashboard's `n` menu.

On a first connection, compare the displayed host-key fingerprint with a trusted
source. Press `y` only if it matches; a changed host key is rejected. Enter the
account password in the masked prompt, not in the command or in chat.
`ssh_connect`, the startup `--ssh` flag, and headless/RPC sessions cannot
start a password connection.
This mode is for direct connections using SSH password authentication, not jump
hosts, keyboard-interactive authentication, or MFA.

On Unix, pi-ssh discards the password after setup and reuses the authenticated
ControlMaster. On Windows, subsequent commands and transfers authenticate in new
SSH sessions, so pi-ssh keeps the password only in memory for the active
connection. Disconnect with `/ssh off` to clear it; switching targets or closing
Pi also clears it. Turning Password login off prompts you to confirm before
closing the current password connection. Key-based connections stay open.
Background operations never open a dialog. If a new login is needed, use
`/ssh reconnect` and enter the password again.

### Dashboard (`/ssh` with no args)

Bare `/ssh` opens an interactive overlay instead of a one-line status:

- connection block (remote, cwd, python3, activation, env, tunnels, sync state)
- a live process table (refreshes every ~2s) with status, runtime, pid
- keys: `↑↓` select · `enter` live output (esc back) · `k` kill · `c` clear
  finished · `r` refresh · `n` connect (profile picker) · `R` hard reconnect ·
  `d` disconnect · `w` cwd · `y` toggle sync · `s` settings · `q`/`esc` close

When connected, a compact `ssh: N running` widget shows above the editor whenever
remote jobs are running, so activity is visible without opening the dashboard.
The agent-facing `ssh_*` tools are unchanged — this is a human/TUI affordance.
Free-form connect strings and `cd` targets prefill the editor with `/ssh …`.

### Agent sitrep (`ssh_status verbose=true`)

`ssh_status` stays terse by default. Pass `verbose: true` when an agent needs the
same one-call situational picture as the dashboard after reconnecting or taking
over a long-running session:

- connection + pi ControlMaster socket state + saved profiles
- remote processes (running/finished, pid/exit, age)
- active monitors and notification policies
- open tunnels
- auto-sync state

Each subsection degrades independently: a transient process-listing failure is
reported as a warning line instead of failing the whole status call.

### Connection profiles

Save the active connection (key, host, cwd, activation, env) and reconnect with a
short handle. Profiles live in `~/.pi/ssh-profiles.json`:

```
/ssh save benchmark            # save current connection as @benchmark
/ssh @benchmark                # reconnect from the saved profile
/ssh @benchmark --env FOO=bar  # trailing tokens override the saved string
```

### Persistent activation / env

`--activate <cmd>` and repeatable `--env KEY=VALUE` attach a shell prefix and
environment that are applied to **every** `ssh_bash` and `ssh_process` run, so a
venv / conda / PYTHONPATH setup is not repeated on each call:

```
/ssh -i key root@host:/work --activate 'source .venv/bin/activate' --env PYTHONPATH=/work/src
```

## Remote commands (`ssh_bash`)

Runs a command on the remote over the shared connection. For **long-running**
work (downloads, training, dev servers) prefer `ssh_process`: an `ssh_bash`
`timeout` kills the local SSH client, which closes the channel and the remote
command is most likely terminated by `SIGHUP`. On timeout `ssh_bash` now returns
an explicit message saying it *was* a timeout, what it did to the remote, and to
re-run under `ssh_process` instead — no more ambiguous "Command aborted".

**Long output is consistent with the local `read`/`bash` tools.** `ssh_read`
takes `offset`/`limit` like local `read`. `ssh_bash` inherits the local bash
truncation: output over ~50KB / 2000 lines is tail-truncated and the **full**
output is spilled to a **local** temp file (`/tmp/pi-bash-*.log`), shown as a
`Full output: …` footer. Page that file with the local `read` tool's
`offset`/`limit` rather than re-running the command, and scope commands with
`head`/`tail`/`grep`/`sed` when you only need part. No remote-specific output
cap or extra params — the behavior mirrors the built-in tools exactly.

## Secrets (`ssh_secret_write`)

Write a secret to a remote file **without the value entering the tool-call
record**. The value is read locally from an env var or a local file and streamed
to the remote over stdin; only the name/path and destination are logged. The
remote file is created under `umask 077` (never briefly world-readable) and
`chmod`ed to `0600` by default.

```
ssh_secret_write remotePath=.env.key fromEnv=PIONEER_API_KEY
ssh_secret_write remotePath=/srv/app/token fromFile=./secret.txt mode=640
```

Use this for API keys / tokens / credentials instead of `ssh_write` or
`ssh_bash` (whose arguments are recorded).

## Background jobs (`ssh_process`)

`start | list | output | logs | kill | clear | attach`. Jobs run under
`<remote-cwd>/.pi-ssh-processes/<id>/` (stdout.log, stderr.log, pid, exit_code).
`list`/`output` report the captured exit code once a job finishes (via an EXIT
trap, so it survives commands that call `exit`). `clear` prunes finished jobs.
For `output`/`logs`/`kill`/`attach`, pass either `id` or `name`; a name resolves
to the newest matching run (for `kill`, the newest running match wins first), so
agents no longer need to copy opaque process ids for named jobs.

### Completion & log notifications (no polling)

`start` accepts notification options. A session-scoped poller watches the job and
pushes a message that **re-engages the agent** when something happens, so you
never loop on `list`/`output`:

- `alertOnSuccess` (default `true`), `alertOnFailure` (default `true`),
  `alertOnKill` (default `false`) — fire on exit, classified by exit code
  (`0` success / `>=128` or missing `exit_code` killed / other failure).
- `logWatches: [{ pattern, stream?, repeat?, notify?, template? }]` — fire when a
  remote log line matches a regex (`stream` default `both`). Each logWatch is
  **sugar for `ssh_monitor create`**: at start it becomes a first-class,
  persisted monitor bound to the job (visible in `ssh_monitor list`, manageable
  with `update`/`pause`/`remove`), so the full notify-policy grammar applies —
  e.g. `notify: "digest:30s"`, `template: "{n}/{total} ETA {eta}"`. See
  `ssh_monitor` below for policies/captures.

Completion notifications report the run duration and, when a **newer run of the
same `name`** was started after this one, tag the alert
`[superseded: a newer run of this name was started after it]` — so a late
failure alert from an obsolete run is not confused with the current one in
parallel multi-run workflows.

The remote job itself runs via `nohup setsid`, so it keeps running regardless of
the local machine. **Mac sleep is safe:** the poller is a local timer that simply
pauses while asleep and, on wake, sweeps the remote logs from byte offsets — no
completion or matching log line is lost, only the notification is delayed until
wake.

**Reconnect / pi-restart safe:** each job persists its notification config to
`notify.json` in the job dir. On every (re)connect — including `ssh_connect`
switching and a full pi restart — pollers are re-armed from disk
(`rehydratePollers`): a finished, un-notified job fires its missed completion
once (guarded by a `notified` marker), and still-running jobs resume watching
from the current log EOF. Reconnecting to the **same** host keeps the in-memory
pollers intact. Use `ssh_process attach <id>` to manually (re)arm notifications
for a job started earlier.

### Live follow

`ssh_process output` accepts `followSeconds: N` to stream new stdout/stderr lines
live for N seconds (remote `timeout … tail -F`) before returning the snapshot —
better than re-polling `output` to watch progress.

## Runtime log monitors (`ssh_monitor`)

`create | list | update | pause | resume | remove | attach`. A **monitor** is a
first-class, runtime-manageable log watch decoupled from `ssh_process`: unlike
`logWatches` (frozen at `start`), you can attach one to **any** running job by id
at **any** time, then change/pause/remove it without restarting the job.

```
ssh_monitor create  source=process:<procId>:stderr  pattern='Traceback'        # -> mon_…
ssh_monitor create  source=process:<procId>:both     pattern='loss=' repeat=true name=loss
ssh_monitor list
ssh_monitor pause   <mon_id>     # resume / remove likewise
ssh_monitor update  <mon_id>  pattern='NaN|inf'      # standalone monitors only
```

### Notify policies (kill the spam)

A **notify policy** controls how matches map to notifications, so a chatty
progress line doesn't ping you per match. Pass `notify=` to `create`/`update`:

```
ssh_monitor create source=process:<id>:stdout \
  pattern='\[(?<n>\d+)/(?<total>\d+)\] DONE'  notify=digest:30s \
  template='progress {n}/{total} · ETA {eta}'
ssh_monitor create source=process:<id>:both pattern='Traceback' notify=throttle:60s
ssh_monitor create source=process:<id>:stdout pattern='step ' notify=every-n:100
ssh_monitor update <mon_id> notify=milestone:0.25,0.5,0.75,1.0
```

- `every-match` (default) — one notification per match (legacy behavior).
- `every-n:N` — fire once per N matches.
- `throttle:DUR` — min gap between fires; the next fire reports how many were
  suppressed in between (`DUR` = `90s` / `5m` / `1h` / bare ms).
- `digest:DUR` — buffer matches and emit one rolling summary per window (flushed
  on the scheduler tick; remainder flushed when the job ends).
- `milestone:f1,f2,…` — fire when progress crosses each fraction; **requires a
  `(?<total>…)` capture** (uses `(?<n>…)` if present, else the match count).

**Named captures** `(?<x>…)` are exposed to an optional `template` as `{x}`,
plus `{count}`, `{matchCount}`, `{line}`, `{total}`, `{pct}`, `{eta}` (ETA/`pct`
need a `total` capture). A non-`every-match` policy keeps matching regardless of
`repeat`.

- **Source** is `process:<procId>[:stdout|stderr|both]` (stream defaults to
  `both`); get `<procId>` from `ssh_process list`. (Process-source only for now;
  `file:`/`probe:` sources + `notifyWhen` land in Phase 3.)
- Matching **seeks to the log's current end** at create, so a monitor attached to
  an already-running job fires only on **new** lines, never historical ones.
- **Standalone** monitors persist to `<remote-cwd>/.pi-ssh-monitors/<id>.json`
  and **re-arm on every (re)connect / pi restart** (seeking each source to EOF),
  exactly like process completion notifications. They auto-remove when their
  bound process is cleared or exits.
- `ssh_process --logWatches` monitors are ordinary standalone monitors (same
  store, fully manageable here) — there is no second-class "sugar" tier. Monitors
  tagged `(legacy)` in `list` are a back-compat shim rebuilt from a pre-upgrade
  job's `notify.json` (every-match, not editable); re-`attach` or recreate them to
  get a first-class monitor.

## Transfer (`ssh_push` / `ssh_pull`)

rsync over the shared connection. `ssh_push` is `.gitignore`-filtered. Both
accept `dryRun: true` to preview a transfer (handy before pushing a large tree)
without writing.

By **default** the result is a single-line summary (files transferred, bytes,
elapsed) so a large push does not flood the agent context. Pass `verbose: true`
for the full per-file itemized list with live progress streaming. The progress
flag is chosen by local rsync version — `--info=progress2` on rsync ≥ 3.1,
`--progress` on the rsync 2.6.9 Apple ships by default (so push/pull work out of
the box on stock macOS). Missing rsync gives an actionable error
(`brew install rsync`).

## Auto-sync (`ssh_sync`)

`start | stop | status`. Does an initial full push, then a debounced local
`fs.watch` rsyncs the workspace to the remote on every change
(`.gitignore`-filtered) — removing the manual `ssh_push` step from the
edit-locally/run-remotely loop. One watcher at a time; stops on disconnect.
Recursive `fs.watch` requires macOS/Windows (on Linux use `ssh_push`).

## Port forwarding (`ssh_tunnel`)

`open | close | list`. Forwards a remote port to a local port via
`ssh -O forward/cancel -L` over the shared ControlMaster, so a remote dev server
/ TensorBoard / Jupyter / web UI is reachable at `http://localhost:<localPort>`.
Tunnels are saved by default in `~/.pi/ssh-tunnels.json` and restored when you
reconnect to the same `remote:cwd`; `close` removes the saved entry. Pass
`save:false` for a temporary tunnel.

`localPort=0` picks a free local port. `wait:true` performs an HTTP readiness
probe against `http://127.0.0.1:<localPort><probePath>` (default `/`) before
returning the final URL; it leaves the tunnel open and reports a warning if the
probe times out.

```
ssh_tunnel open  remotePort=8080            # localhost:8080 -> remote 127.0.0.1:8080
ssh_tunnel open  localPort=0 remotePort=6006 wait=true   # auto local port + HTTP readiness
ssh_tunnel open  localPort=9000 remotePort=6006 save=false   # temporary TensorBoard
ssh_tunnel list
ssh_tunnel close localPort=8080
```

## Tool-call titles

Every `ssh_*` tool renders a rich one-line title that reads like the local tool:
the `[root@host]` badge first (in `muted`), then the **local** tool label
(`read`/`edit`/`ls`/`$`/… in `toolTitle` bold), the path/command argument in
`accent`, and the read line-range in `warning`:

```
[root@host] read src/agents/openclaw/eval/types.py:100-139
[root@host] edit src/agents/openclaw/eval/types.py (2 edits)   → result: +12 -3 colored diff
[root@host] $ pytest -q tests/ (timeout 60s)
[root@host] process start "train" $ python train.py
```

`ssh_read` reuses the local read result renderer (syntax highlight + truncation
note); `ssh_edit` shows a colored `+adds -dels` diff parsed from the remote patch.
The host tag and remote-relative paths come from the live connection at render
time (best-effort; never throws if disconnected).

## Reconnection

Foreground file/read tools (`ssh_read`/`ls`/`find`/`grep`/`write`/`edit`/
`secret_write`) auto-recover from transient transport drops: on a connection-level
failure the dead ControlMaster is torn down and the command is retried with
exponential backoff (1, 2, 4 … capped 30s) up to 10 attempts, showing a live
status `Reconnecting user@host — attempt 2/10, retry in 1s…` and an info/error
notice on recovery/give-up. It only re-runs on transport failures (where the
command never executed), so re-running is safe.

This transient-drop recovery is different from a **hard reconnect**. SSH
ControlMaster sessions keep login-time credentials (supplementary groups, PAM
limits, login env) from when the master authenticated. If those change on the
remote, run `/ssh reconnect`, `/ssh --fresh <target>`, or `ssh_connect` with
`fresh:true` to close the old pi ControlMaster before reconnecting. Active
process/monitor state is repointed for the same target, and active/saved tunnels
are re-issued after the new master is created.

Gated by `AsyncLocalStorage` so background pollers (process/widget monitoring)
never block on a long backoff — they keep failing fast and retrying next tick.
`ssh_bash` and `ssh_process start` intentionally keep the single retry (re-running
a long/launching command up to 10× would be unsafe).

## Design notes

- OpenSSH ControlMaster multiplexing — one persistent master per connection; explicit hard reconnect refreshes login state without disabling multiplexing.
- Real in-place remote `ssh_edit` via python3 (diff returned); read-rewrite fallback when python3 is absent.
- POSIX-safe quoting; payloads sent via stdin; remote-path escapes rejected.
- Retry-once on transport drops (ControlMaster reset); poller ticks swallow
  transient per-tick failures so a stale socket after wake can never kill it.
- Internal machine-parsed reads (status / log deltas) use a non-login shell so a
  remote profile banner cannot corrupt status parsing or byte offsets.
- `ssh_read` reports a useful reason (missing / is-a-directory / unreadable)
  instead of an opaque `SSH failed (1)`.
- `ssh_find` returns paths relative to the remote search root (not mangled
  `../../../` paths) and honors `.gitignore` via remote `git check-ignore`.
- `ssh_bash` accepts `tty: true` to allocate a remote pty (`ssh -tt`) for
  commands that need a terminal.

## Type-check (dev)

`package-lock.json` is intentionally not committed: the pi peers are linked to
whatever pi install the machine has, so a committed lock hard-codes one
machine's absolute pi path. For a dev checkout:

```bash
npm install
mkdir -p node_modules/@earendil-works
PIROOT=$(npm root -g)/@earendil-works/pi-coding-agent
ln -sfn "$PIROOT" node_modules/@earendil-works/pi-coding-agent
ln -sfn "$PIROOT/node_modules/@earendil-works/pi-tui" node_modules/@earendil-works/pi-tui
ln -sfn "$PIROOT/node_modules/typebox" node_modules/typebox
npm run typecheck
```

Or type-check against pi's own types without linking:

```bash
PIROOT=$(dirname "$(command -v pi)")/../lib/node_modules/@earendil-works/pi-coding-agent
# or locate it: npm root -g
TSC=$(find "$(npm root -g)" -path '*typescript/lib/tsc.js' | head -1)
node "$TSC" --noEmit --skipLibCheck --strict --target es2022 --module esnext \
  --moduleResolution bundler --types node \
  --typeRoots "$PIROOT/node_modules/@types" index.ts
```

The regression suite and type-check are verified against pi 1.5.2. For an
isolated dev checkout without a globally installed pi:

```bash
npm install --legacy-peer-deps=false --no-save @earendil-works/pi-coding-agent@1.5.2 @earendil-works/pi-tui@1.5.2 typebox@1.3.27
npm test
npm run typecheck
```

The optional real-SSH integration test starts a disposable loopback sshd, uses
temporary keys, and cleans up its own connections. On Linux with
`/usr/sbin/sshd` installed and `/run/sshd` available:

```bash
PI_SSH_INTEGRATION=1 node --import tsx --test src/ssh/integration.test.ts
```

On Windows, an additional opt-in test uses an existing SSH host alias such as
`wsl` to verify native SSH config/identity resolution, file/search/bash tools,
reconnect, binary tar transfers and dedicated local forwarding. The POSIX host
needs key-based authentication, bash, Python 3, tar and local TCP forwarding;
its SSH listener must be reachable through its own loopback address. The test
creates and removes temporary directories without changing keys or SSH config:

```powershell
$env:PI_SSH_WINDOWS_TARGET = "wsl"
node --import tsx --test src/ssh/windows.integration.test.ts src/ssh/passphrase.integration.test.ts
```

The passphrase integration test starts a disposable WSL sshd and creates its
own encrypted key and isolated `authorized_keys` file. It disables the agent,
checks wrong/correct input, masking, cache reuse across independent sessions,
transfers, tunnels, reconnect and cancellation. It never changes the user's
keys, SSH config or agent service. Portable tests also unlock a real temporary
encrypted key using `ssh-keygen` through the local askpass helper.

CI runs the portable suite on Windows and Linux. POSIX shell SSH shims are
skipped on Windows; its native OpenSSH option parsing and tar/Git dry-run tests
still run. The disposable loopback-sshd integration test runs on Linux only;
the Windows-to-WSL test requires an explicitly configured target.
</content>
