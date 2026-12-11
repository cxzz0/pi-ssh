import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SshTarget } from "./types";
import { buildLaunchCommand } from "./process-launch";
import { buildClearCommand, buildKillCommand, buildProcessListCommand, processRunScript } from "./process-queries";
import { buildStatusCommand, parseProcessStatus } from "./process-status";

const posix = { skip: process.platform === "win32" };
const bash = (cmd: string, input?: string, env = process.env) => spawnSync("bash", ["-c", cmd], { input, env, encoding: "utf8", timeout: 15000 });
function checked(cmd: string, input?: string) {
	const r = bash(cmd, input);
	assert.equal(r.status, 0, r.error?.message || r.stderr);
	return r.stdout;
}
const text = (path: string) => readFileSync(path, "utf8");
async function waitFile(file: string) {
	for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise(r => setTimeout(r, 10));
	return text(file);
}
function job(cwd: string, id: string, command: string) {
	const root = join(cwd, "jobs");
	const target: SshTarget = { remote: "fixture", remoteCwd: cwd, remoteHome: cwd, socket: "unused", sshOptions: [], shellKind: "bash", loginShell: "bash", hasPython: true,
		defaultCommandPrefix: 'export PRE=one', defaultEnv: { ARG: "old" } };
	const script = processRunScript(target, { command, env: { ARG: "new" }, commandPrefix: 'export PRE="${PRE}two"' }, cwd);
	return { script, root, dir: join(root, id), launch: buildLaunchCommand(root, id, id, "{}", Buffer.byteLength(command)) };
}

test("fixed supervisor records the actual Bash exit independent of payload shell semantics", posix, async () => {
	const cwd = mkdtempSync(join(tmpdir(), "supervisor '"));
	try {
		writeFileSync(join(cwd, "run.sh"), "exit \"$RC\"\n");
		const cases: [string, number, string?][] = [
			["export RC=0; exec bash ./run.sh", 0], ["export RC=23; exec bash ./run.sh", 23],
			["trap 'echo mine' EXIT; exit 7", 7, "mine\n"], ["if ; then fi", 2],
			["set -e; false; exit 42", 1], ["false; echo ok", 0, "ok\n"],
			["read -r line", 1], ["cat <<'INNER'\n)\nINNER", 0, ")\n"],
			['printf "%s:%s:%s:%s" "${0##*/}" "${BASH_SOURCE[0]##*/}" "$ARG" "$PRE"', 0, "run.sh:run.sh:new:onetwo"],
		];
		for (const [i, [command, rc, stdout]] of cases.entries()) {
			const { dir, script, launch } = job(cwd, `job${i}`, command);
			checked(launch, script);
			assert.equal(await waitFile(join(dir, "exit_code")), `${rc}\n`, command);
			assert.equal(text(join(dir, "command")), command);
			if (stdout !== undefined) assert.equal(text(join(dir, "stdout.log")), stdout);
			assert.ok(existsSync(join(dir, "ready")));
			assert.notEqual(bash(launch, "exit 99").status, 0, "exclusive directory rejects launch retry");
		}
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("launch probes python3 fallback and diagnoses missing detach support", posix, async () => {
	const cwd = mkdtempSync(join(tmpdir(), "py-launch-"));
	try {
		const bin = join(cwd, "bin"); mkdirSync(bin);
		for (const tool of ["bash", "mkdir", "cat", "chmod", "tail", "head", "mv", "sleep"]) symlinkSync(checked(`type -P ${tool}`).trim(), join(bin, tool));
		const env = { ...process.env, PATH: bin };
		const first = job(cwd, "none", "exit 8"), second = job(cwd, "python", "exit 8");
		const failed = bash(first.launch, first.script, env);
		assert.notEqual(failed.status, 0); assert.match(failed.stderr, /need setsid or python3/);
		symlinkSync(checked('type -P python3').trim(), join(bin, "python3"));
		const launched = bash(second.launch, second.script, env);
		assert.equal(launched.status, 0, launched.stderr);
		assert.equal(await waitFile(join(second.dir, "exit_code")), "8\n");
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("committed exit beats a live PID in status, list and clear; no malformed status becomes success", posix, () => {
	const root = mkdtempSync(join(tmpdir(), "status-")); const d = join(root, "job"); mkdirSync(d);
	try {
		writeFileSync(join(d, "pid"), String(process.pid)); writeFileSync(join(d, "exit_code"), "23\n");
		assert.deepEqual(parseProcessStatus(checked(buildStatusCommand(d))), { status: "done", code: 23 });
		assert.match(checked(buildProcessListCommand(root)), /job\texited\texit=23/);
		for (const bad of ["done\t0junk\n", "unknown\t0\n", "running\t23\n", "done\t 0", "done\t0\tjunk"]) assert.equal(parseProcessStatus(bad), null);
		const finished = bash(buildKillCommand(d));
		assert.notEqual(finished.status, 0); assert.match(finished.stderr, /already finished/);
		assert.ok(existsSync(join(d, "cancelled"))); assert.ok(existsSync(join(d, "notified")));
		assert.match(checked(buildClearCommand(root)), /Cleared 1/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("an unreaped supervisor without exit_code is done, not still running", posix, () => {
	const dir = mkdtempSync(join(tmpdir(), "zombie-"));
	try {
		// Keep the exited child waitable (kill -0 succeeds) until after the probe.
		const r = spawnSync("python3", ["-c", `import os, subprocess, sys, time
p = subprocess.Popen(['true'])
try:
    while not subprocess.check_output(['ps', '-o', 'stat=', '-p', str(p.pid)]).strip().startswith(b'Z'):
        time.sleep(.01)
    open(os.path.join(sys.argv[1], 'pid'), 'w').write(str(p.pid))
    os.kill(p.pid, 0)
    subprocess.run(['bash', '-c', sys.argv[2]], check=True)
finally:
    p.wait()`, dir, buildStatusCommand(dir)], { encoding: "utf8", timeout: 3000 });
		assert.equal(r.status, 0, r.stderr); assert.deepEqual(parseProcessStatus(r.stdout), { status: "done", code: null });
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TERM-responsive group drains and releases its supervisor without escalation", posix, async () => {
	const cwd = mkdtempSync(join(tmpdir(), "group-term-"));
	try {
		const { dir, script, launch } = job(cwd, "job", `trap 'exit 42' TERM; touch started; sleep 15`);
		checked(launch, script); await waitFile(join(cwd, "started"));
		assert.match(checked(buildKillCommand(dir)), /killed/);
		assert.equal(text(join(dir, "exit_code")), "42\n");
		assert.ok(existsSync(join(dir, "cancelled")));
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("verified cancellation rejects invalid and non-leader PIDs; terminates a detached group including a TERM-resistant grandchild", posix, async () => {
	const cwd = mkdtempSync(join(tmpdir(), "group '"));
	try {
		// The payload dies on TERM but its grandchild survives TERM. The supervisor
		// must remain verifiable until the grace period expires and KILL is needed.
		const { dir, script, launch } = job(cwd, "group", `sh -c 'trap "" TERM; echo "$$" > child; exec sleep 15' & wait`);
		checked(launch, script);
		const pidFile = join(dir, "pid"); const leader = text(pidFile);
		const child = (await waitFile(join(cwd, "child"))).trim();
		for (const stale of ["", "x", "0", "1", "-1", child]) {
			writeFileSync(pidFile, stale);
			const result = bash(buildKillCommand(dir));
			assert.notEqual(result.status, 0); assert.match(result.stderr, /invalid supervisor PID|cannot verify/);
			assert.ok(!existsSync(join(dir, "cancelled")));
			process.kill(Number(child), 0);
		}
		writeFileSync(pidFile, leader);
		const ready = text(join(dir, "ready")); writeFileSync(join(dir, "ready"), "wrong instance\n");
		assert.match(bash(buildKillCommand(dir)).stderr, /cannot verify/);
		writeFileSync(join(dir, "ready"), ready);
		assert.match(checked(buildKillCommand(dir)), /killed/);
		const state = bash(`ps -p ${Number(child)} -o stat=`).stdout.trim();
		assert.ok(state === "" || state.startsWith("Z"), `child still live: ${state}`);
		assert.ok(existsSync(join(dir, "notified")));
		assert.deepEqual(parseProcessStatus(checked(buildStatusCommand(dir))), { status: "cancelled", code: null });
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});
