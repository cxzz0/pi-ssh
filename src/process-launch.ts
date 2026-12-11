import { shQuote } from "./utils";

// The payload owns its own shell, including EXIT traps, exec, and shell options.
// Only this fixed session leader writes supervisor metadata. A caught TERM (not
// SIG_IGN) still has the default disposition in the child Bash.
const SUPERVISOR = `#!/usr/bin/env bash
d=\${0%/*}
trap ':' TERM
printf '%s\\n' "$$" > "$d/pid.tmp" && mv -f "$d/pid.tmp" "$d/pid" || exit 125
printf '%s\\n' "$$" "$BASH -- $0" > "$d/ready.tmp" && mv -f "$d/ready.tmp" "$d/ready" || exit 125
rc=0
"$BASH" -- "$d/run.sh" </dev/null || rc=$?
# Keep the verified leader of a cancelling group until its descendants drain.
# A bounded FIFO read needs no helper process and survives a lost kill client.
if [[ -p "$d/cancelling/release" ]]; then read -r -t 10 <> "$d/cancelling/release" || :; fi
printf '%s\\n' "$rc" > "$d/exit_code.tmp" && mv -f "$d/exit_code.tmp" "$d/exit_code" || exit 125
exit "$rc"
`;

const PYTHON_LAUNCH = `import subprocess, sys
bash, d = sys.argv[1:]
with open(d + '/stdout.log', 'wb') as out, open(d + '/stderr.log', 'wb') as err:
    subprocess.Popen([bash, '--', d + '/supervisor.sh'], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=out, stderr=err)`;

// stdin is exactly run.sh. Preserve the legacy command file without duplicating
// potentially large or sensitive payload text in the SSH argument vector.
export function buildLaunchCommand(root: string, id: string, name: string, notifyJson: string, commandBytes: number): string {
	return `set -e
root=${shQuote(root)}
d="$root"/${shQuote(id)}
mkdir -p -- "$root"
mkdir -- "$d"
printf %s ${shQuote(name)} > "$d/name"
cat > "$d/run.sh"
chmod +x "$d/run.sh"
tail -c ${commandBytes + 1} "$d/run.sh" | head -c ${commandBytes} > "$d/command"
printf %s ${shQuote(SUPERVISOR)} > "$d/supervisor.sh"
if command -v setsid >/dev/null; then
  nohup setsid "$BASH" -- "$d/supervisor.sh" </dev/null > "$d/stdout.log" 2> "$d/stderr.log" &
elif command -v python3 >/dev/null; then
  python3 -c ${shQuote(PYTHON_LAUNCH)} "$BASH" "$d"
else
  echo 'cannot launch a detached session: need setsid or python3' >&2; exit 125
fi
for ((i=0; i<100; i++)); do
  if [[ -f "$d/ready" || -f "$d/exit_code" ]]; then
    printf %s ${shQuote(notifyJson)} > "$d/notify.tmp"
    mv -f "$d/notify.tmp" "$d/notify.json"
    printf '%s\\n' ${shQuote(id)}; exit 0
  fi
  sleep .05
done
echo 'supervisor did not publish readiness' >&2
cat "$d/stderr.log" >&2
exit 125`;
}
