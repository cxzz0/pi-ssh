import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SshTarget } from "./types";
import { createPollerManager } from "./poller";
import { createMonitorManager } from "./monitor";
import { sendProcessMessage } from "./notify";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeFakeSsh(stateDir: string): string {
	const bin = mkdtempSync(join(tmpdir(), "fake-ssh-bg-"));
	const script = `#!/bin/bash
cmd="\${@: -1}"
state="${stateDir}"
if [[ "$cmd" == *"kill -0"* ]]; then
  if [[ -f "$state/done" ]]; then printf 'done\\t%s\\n' "$(cat "$state/code")"; else printf 'running\\t\\n'; fi
  exit 0
fi
if [[ "$cmd" == *"mkdir -p"* ]] || [[ "$cmd" == *"rm -f"* ]] || [[ "$cmd" == *"touch --"* ]]; then
  exit 0
fi
if [[ "$cmd" == *"tail -n 15"* ]]; then echo "log tail"; exit 0; fi
if [[ "$cmd" == *"wc -c"* ]] || [[ "$cmd" == *"stat"* ]]; then echo "0"; exit 0; fi
if [[ -f "$state/probe_out" ]]; then cat "$state/probe_out"; fi
exit 0
`;
	const p = join(bin, "ssh");
	writeFileSync(p, script);
	chmodSync(p, 0o755);
	return bin;
}

function makeTarget(): SshTarget {
	return {
		remote: "u@h",
		remoteCwd: "/remote",
		socket: "/tmp/fake.sock",
		sshOptions: [],
		shellKind: "bash",
		hasPython: false,
	} as unknown as SshTarget;
}

test("SSH alerts steer a busy session and still wake an idle one", () => {
	const sent: Array<{ msg: any; opts: unknown }> = [];
	const pi = { sendMessage: (msg: unknown, opts: unknown) => sent.push({ msg, opts }) } as any;
	const start = Date.now();
	const details = { kind: "completion", outcome: "failure", code: 1, procId: "job1" };
	sendProcessMessage(pi, "build failed", details);
	assert.equal(sent.length, 1);
	const { msg, opts } = sent[0];
	assert.deepEqual(opts, { triggerTurn: true, deliverAs: "steer" });
	assert.equal(msg.customType, "ssh-process");
	assert.equal(msg.content, "build failed");
	assert.equal(msg.details.deliveryMode, "steer");
	assert.ok(start <= msg.details.queuedAt && msg.details.queuedAt <= Date.now());
	assert.equal(msg.details.procId, details.procId);
	assert.equal(msg.details.code, 1);
});

test("poller emits task:subagent:lifecycle started on start and aborted/completed on stop", () => {
	const events: Array<{ event: string; payload: any }> = [];
	const pi = {
		sendMessage() {},
		events: {
			emit(event: string, payload: unknown) {
				events.push({ event, payload });
			},
		},
	} as any;

	const mgr = createPollerManager(pi);
	mgr.startPoller({
		procId: "job1",
		name: "build",
		dir: "/remote/.pi-ssh-processes/job1",
		target: makeTarget(),
		alertOnSuccess: true,
		alertOnFailure: true,
		alertOnKill: false,
	});
	// Duplicate start is idempotent.
	mgr.startPoller({
		procId: "job1",
		name: "build",
		dir: "/remote/.pi-ssh-processes/job1",
		target: makeTarget(),
		alertOnSuccess: true,
		alertOnFailure: true,
		alertOnKill: false,
	});
	assert.deepEqual(events, [
		{ event: "task:subagent:lifecycle", payload: { id: "ssh:proc:job1", status: "started" } },
	]);

	mgr.stopPoller("job1");
	mgr.stopPoller("job1");
	assert.deepEqual(events, [
		{ event: "task:subagent:lifecycle", payload: { id: "ssh:proc:job1", status: "started" } },
		{ event: "task:subagent:lifecycle", payload: { id: "ssh:proc:job1", status: "aborted" } },
	]);

	// Non-alerting poller does not start or emit lifecycle events.
	mgr.startPoller({
		procId: "job2",
		name: "quiet",
		dir: "/remote/.pi-ssh-processes/job2",
		target: makeTarget(),
		alertOnSuccess: false,
		alertOnFailure: false,
		alertOnKill: false,
	});
	assert.equal(events.length, 2);
});

test("monitor emits task:subagent:lifecycle across create, pause, resume, one-shot fire, update re-arm and stopAll", {
	skip: process.platform === "win32" ? "Uses POSIX fake ssh" : false,
}, async () => {
	const state = mkdtempSync(join(tmpdir(), "monitor-bg-"));
	const fakeBin = makeFakeSsh(state);
	const savedPath = process.env.PATH ?? "";
	process.env.PATH = `${fakeBin}:${savedPath}`;

	const events: Array<{ event: string; payload: any }> = [];
	const delivered: string[] = [];
	const pi = {
		sendMessage(msg: any) {
			delivered.push(String(msg?.content ?? msg));
		},
		events: {
			emit(event: string, payload: unknown) {
				events.push({ event, payload });
			},
		},
	} as any;

	const mgr = createMonitorManager(pi);
	try {
		const m = await mgr.create(makeTarget(), {
			source: { kind: "probe", command: "echo 1", intervalMs: 500 },
			notifyWhen: "value==42",
			repeat: false,
			name: "watch-build",
		});
		const id = `ssh:mon:${m.id}`;
		assert.deepEqual(events, [{ event: "task:subagent:lifecycle", payload: { id, status: "started" } }]);

		await mgr.pause(m.id);
		assert.deepEqual(events.at(-1), { event: "task:subagent:lifecycle", payload: { id, status: "aborted" } });

		await mgr.resume(m.id);
		assert.deepEqual(events.at(-1), { event: "task:subagent:lifecycle", payload: { id, status: "started" } });

		// Trigger one-shot match: should emit completed and leave waiting_bg.
		writeFileSync(join(state, "probe_out"), "42\n");
		await sleep(3500);
		assert.equal(delivered.length, 1);
		assert.deepEqual(events.at(-1), { event: "task:subagent:lifecycle", payload: { id, status: "completed" } });

		// Updating notifyWhen re-arms the one-shot monitor and re-enters waiting_bg.
		writeFileSync(join(state, "probe_out"), "0\n");
		await mgr.update(m.id, { notifyWhen: "value==99" });
		assert.deepEqual(events.at(-1), { event: "task:subagent:lifecycle", payload: { id, status: "started" } });

		// stopAll cleanly aborts active monitor.
		mgr.stopAll();
		assert.deepEqual(events.at(-1), { event: "task:subagent:lifecycle", payload: { id, status: "aborted" } });
	} finally {
		mgr.stopAll();
		process.env.PATH = savedPath;
	}
});
