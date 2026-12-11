import type { SshTarget } from "./types";
import { shQuote } from "./utils";

// IDs are local to a remote registry. A slow kill can return after a target switch.
export interface JobLocation { remote: string; dir: string }
export function matchesLocation(t: SshTarget, dir: string, match?: JobLocation): boolean {
	return !match || (t.remote === match.remote && dir === match.dir);
}

export function processRoot(t: SshTarget): string {
	return `${t.remoteCwd}/.pi-ssh-processes`;
}

// Shared remote snapshot. Committed terminal metadata wins even if kill -0
// succeeds for a zombie or reused PID.
export const READ_PROCESS_STATUS = `pid=$(cat "$d/pid" 2>/dev/null || :); code='';
if [[ ! -d "$d" ]]; then status=gone
elif [[ -f "$d/cancelled" ]]; then status=cancelled
elif [[ -f "$d/exit_code" ]]; then status=done; code=$(cat "$d/exit_code") || exit 1
elif [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
  status=running
  # A supervisor killed before committing exit_code can itself be unreaped.
  if [[ -r "/proc/$pid/stat" ]] && IFS= read -r stat < "/proc/$pid/stat"; then
    [[ "\${stat##*) }" == Z\\ * ]] && status=done
  else
    stat=$(ps -o stat= -p "$pid" 2>/dev/null) && [[ "$stat" =~ ^[[:space:]]*Z ]] && status=done
  fi
else status=done; fi`;

export function buildStatusCommand(dir: string): string {
	// A remote cancellation can span several polls (including a final payload
	// exit). Defer delivery until its owner commits the terminal markers. This
	// fence is separate from the registry's actual running/exited status.
	return `d=${shQuote(dir)}; ${READ_PROCESS_STATUS};
if [[ "$status" != cancelled && -f "$d/cancelling/owner" ]] && owner=$(cat "$d/cancelling/owner") && [[ "$owner" =~ ^[1-9][0-9]*$ ]] && kill -0 "$owner" 2>/dev/null; then exit 75; fi
printf '%s\\t%s\\n' "$status" "$code"`;
}

export function parseProcessStatus(text: string): { status: "done" | "running" | "gone" | "cancelled"; code: number | null } | null {
	const line = text.replace(/\r?\n$/, "").split("\n").at(-1);
	const match = /^(running|gone|cancelled|done)(?:\t(\d*))?$/.exec(line ?? "");
	if (!match || (match[1] !== "done" && match[2])) return null;
	const code = match[2] ? Number(match[2]) : null;
	if (code !== null && !Number.isSafeInteger(code)) return null;
	return { status: match[1] as "done" | "running" | "gone" | "cancelled", code };
}
