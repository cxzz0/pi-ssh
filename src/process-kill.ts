import type { SshContext } from "./context";
import type { SshTarget } from "./types";
import { shQuote } from "./utils";
import { processRoot } from "./process-status";
import { runRemoteCommand, sshFailureMessage } from "./ssh/transport";

// Suppress delivery, not tracking, during a foreground cancellation. On failure
// the original poller, monitor offsets and lifecycle registrations remain live.
const pending = new Set<string>();
const key = (t: SshTarget, dir: string) => JSON.stringify([t.remote, dir]);
export const killPending = (t: SshTarget, dir: string) => pending.has(key(t, dir));
const ALREADY_FINISHED = 3;

export function buildKillCommand(dir: string): string {
	return `d=${shQuote(dir)}
fail() { echo "$*" >&2; exit 2; }
mark_cancelled() { touch -- "$d/cancelled" "$d/notified" || fail 'could not persist cancellation'; }
finished() { mark_cancelled; echo 'process already finished; no signal sent' >&2; exit ${ALREADY_FINISHED}; }
[[ -d "$d" ]] || fail 'process not found'
[[ ! -f "$d/exit_code" && ! -f "$d/cancelled" ]] || finished
pid=$(cat "$d/pid") && [[ "$pid" =~ ^[1-9][0-9]*$ && "$pid" != 1 ]] || fail 'missing or invalid supervisor PID'
# The leader publishes its PID and exact script invocation before running user code.
# Legacy jobs without identity metadata are deliberately not signalled.
ids() {
  ps -p "$1" -o pgid= -o sid= 2>/dev/null || python3 -c 'import os,sys; p=int(sys.argv[1]); print(os.getpgid(p), os.getsid(p))' "$1"
}
verify() {
  local argv leader own pg sid opg osid ready
  leader=$(ids "$pid") && read -r pg sid <<< "$leader" && [[ "$pg" == "$pid" && "$sid" == "$pid" ]] || return 1
  own=$(ids "$$") && read -r opg osid <<< "$own" && [[ "$opg" =~ ^[0-9]+$ && "$osid" =~ ^[0-9]+$ && "$pid" != "$opg" && "$pid" != "$osid" ]] || return 1
  argv=$(ps -ww -p "$pid" -o args=) && [[ "$argv" == */bash" -- $d/supervisor.sh" ]] || return 1
  ready=$(cat "$d/ready") && [[ "$ready" == "$pid"$'\\n'"$argv" ]]
}
verify || fail 'cannot verify dedicated supervisor identity, PGID and SID; no signal sent'
mkdir -- "$d/cancelling" || fail 'another cancellation is in progress'
trap 'rm -f -- "$d/cancelling/release" "$d/cancelling/owner"; rmdir -- "$d/cancelling"' EXIT
printf '%s\\n' "$$" > "$d/cancelling/owner" && mkfifo "$d/cancelling/release" && exec 3<> "$d/cancelling/release" || fail 'cannot prepare cancellation'
[[ ! -f "$d/exit_code" ]] || finished
verify || fail 'supervisor identity changed before TERM'
kill -TERM -- -"$pid" || fail 'TERM to process group failed'
# Ignore zombies: they cannot execute, but may remain indefinitely under PID 1.
# Reject failed/empty/malformed ps output rather than interpreting it as death.
scan() {
  local counts
  counts=$(set -o pipefail; LC_ALL=C ps -A -o pid= -o pgid= -o stat= | awk -v pid="$pid" '
    NF != 3 || $1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ { bad=1 }
    $2 == pid && $3 !~ /^Z/ { live++; if ($1 != pid) children++ }
    END { if (!NR || bad) exit 1; print live+0, children+0 }') || fail 'cannot inspect process group'
  read -r live descendants <<< "$counts"
}
for phase in TERM KILL; do
  for ((i=0; i<15; i++)); do
    scan
    if (( ! live )); then mark_cancelled; printf 'killed %s\\n' "$pid"; exit 0; fi
    if (( ! descendants )); then printf '\\n' >&3 || fail 'cannot release supervisor'; fi
    sleep .05
  done
  if [[ "$phase" == TERM ]]; then
    verify || fail 'cannot revalidate supervisor before escalation'
    kill -KILL -- -"$pid" || fail 'KILL to process group failed'
  fi
done
fail 'process group is still live after KILL'`;
}

export async function killProcess(ctx: Pick<SshContext, "poller" | "monitors">, t: SshTarget, id: string, signal?: AbortSignal): Promise<string> {
	const dir = `${processRoot(t)}/${id}`;
	const k = key(t, dir);
	if (pending.has(k)) throw new Error("Cancellation is already in progress");
	pending.add(k);
	try {
		const r = await runRemoteCommand(t, buildKillCommand(dir), { signal, login: false });
		if (r.code === 0 || r.code === ALREADY_FINISHED) {
			const location = { remote: t.remote, dir };
			ctx.poller.stopPoller(id, location);
			await ctx.monitors.stopForProcess(id, location);
		}
		if (r.code !== 0) throw new Error(`${sshFailureMessage(r)}: ${r.stderr.toString().trim() || r.stdout.toString().trim()}`);
		return r.stdout.toString().trim();
	} finally {
		pending.delete(k);
	}
}
