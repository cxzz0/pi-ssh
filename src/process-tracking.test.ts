import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMonitorManager } from "./monitor";
import { createPollerManager, effectiveAlerts } from "./poller";
import { killProcess } from "./process-kill";
import { processRoot } from "./process-queries";
import type { SshTarget } from "./types";

const posix = { skip: process.platform === "win32" };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(predicate: () => boolean) {
	for (let i = 0; i < 300; i++) { if (predicate()) return; await sleep(10); }
	assert.fail("timed out waiting for fixture");
}

// Execute the actual generated remote commands in local Bash. Delay one SSH
// response *after* it obtains its snapshot, across a stop + reattach boundary.
async function fixture(run: (f: {
	t: SshTarget; root: string; dir: string; events: string[]; delivered: string[];
	poller: ReturnType<typeof createPollerManager>; monitors: ReturnType<typeof createMonitorManager>;
}) => Promise<void>) {
	const root = mkdtempSync(join(tmpdir(), "process-race-"));
	const savedPath = process.env.PATH;
	writeFileSync(join(root, "ssh"), `#!/bin/bash
cmd="\${@: -1}"; root="\${0%/*}"
if [[ -f "$root/delay" && "$cmd" == *"$(cat "$root/delay")"* ]] && mkdir "$root/claimed" 2>/dev/null; then
  bash -c "$cmd" > "$root/snapshot"; rc=$?
  touch "$root/held"
  for ((i=0; i<400; i++)); do [[ -f "$root/release" ]] && break; sleep .01; done
  cat "$root/snapshot"; touch "$root/returned"; exit "$rc"
fi
exec bash -c "$cmd"
`, { mode: 0o755 });
	process.env.PATH = `${root}:${savedPath}`;
	const t: SshTarget = { remote: "local-fixture", remoteHome: root, remoteCwd: root, socket: "fixture", hasPython: true, sshOptions: [], loginShell: "bash", shellKind: "bash" };
	const dir = join(processRoot(t), "job"); mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "stdout.log"), "MATCH\n"); writeFileSync(join(dir, "stderr.log"), "");
	const events: string[] = [], delivered: string[] = [];
	const pi = { events: { emit: (_: string, e: { status: string }) => events.push(e.status) }, sendMessage: (m: { content: string }) => delivered.push(m.content) } as any;
	const poller = createPollerManager(pi, 40), monitors = createMonitorManager(pi, 40);
	try { await run({ t, root, dir, events, delivered, poller, monitors }); }
	finally {
		poller.stopAll(); monitors.stopAll();
		writeFileSync(join(root, "release"), "");
		process.env.PATH = savedPath; rmSync(root, { recursive: true, force: true });
	}
}

test("an in-flight completion cannot emit, mark, or stop a replacement poller", posix, async () => {
	await fixture(async ({ poller, t, dir, root, events, delivered }) => {
		writeFileSync(join(root, "delay"), "tail -n 15");
		writeFileSync(join(dir, "exit_code"), "0");
		const args = { procId: "job", dir, name: "job", target: t, ...effectiveAlerts({}) };
		poller.startPoller(args); await until(() => existsSync(join(root, "held")));
		poller.stopPoller("job"); rmSync(join(dir, "exit_code")); writeFileSync(join(dir, "pid"), String(process.pid));
		poller.startPoller(args); writeFileSync(join(root, "release"), "");
		await until(() => existsSync(join(root, "returned"))); await sleep(100);
		assert.deepEqual(delivered, []); assert.equal(existsSync(join(dir, "notified")), false); assert.ok(poller.has("job"));
		poller.stopAll(); assert.deepEqual(events, ["started", "aborted", "started", "aborted"]);
	});
});

test("a stopped final monitor sweep cannot emit stale matches or delete a rehydrated monitor file", posix, async () => {
	await fixture(async ({ monitors, t, dir, root, events, delivered }) => {
		writeFileSync(join(root, "delay"), "tail -c +"); writeFileSync(join(dir, "exit_code"), "0");
		await monitors.createForProcess(t, "job", [{ pattern: "MATCH", stream: "stdout" }]);
		const id = monitors.list()[0].id, file = join(root, ".pi-ssh-monitors", `${id}.json`);
		await until(() => existsSync(join(root, "held")));
		monitors.stopAll(); rmSync(join(dir, "exit_code")); writeFileSync(join(dir, "pid"), String(process.pid));
		await monitors.rehydrate(t); assert.ok(monitors.has(id)); writeFileSync(join(root, "release"), "");
		await until(() => existsSync(join(root, "returned"))); await sleep(100);
		assert.deepEqual(delivered, []); assert.ok(existsSync(file)); assert.ok(monitors.has(id));
		monitors.stopAll(); assert.deepEqual(events, ["started", "aborted", "started", "aborted"]);
	});
});

test("rehydrate defaults missing alertOnKill to true, preserves false, and skips durable cancellations", posix, async () => {
	await fixture(async ({ poller, t, dir, events, delivered }) => {
		assert.equal(effectiveAlerts({}, { alertOnKill: false }).alertOnKill, false);
		const cfg = { alertOnSuccess: false, alertOnFailure: false };
		writeFileSync(join(dir, "notify.json"), JSON.stringify(cfg)); writeFileSync(join(dir, "exit_code"), "200");
		for (const id of ["silent", "cancel"]) {
			const d = join(processRoot(t), id); mkdirSync(d);
			writeFileSync(join(d, "notify.json"), JSON.stringify(id === "silent" ? { ...cfg, alertOnKill: false } : cfg));
			if (id === "cancel") writeFileSync(join(d, "cancelled"), "");
		}
		await poller.rehydrate(t); assert.ok(poller.has("job")); assert.ok(!poller.has("silent") && !poller.has("cancel"));
		await until(() => !poller.has("job"));
		assert.equal(delivered.length, 1); assert.match(delivered[0], /signal-like.*exit 200/); assert.deepEqual(events, ["started", "completed"]);
	});
});

test("failed cancellation of a live job leaves its poller and monitors armed", posix, async () => {
	await fixture(async ({ poller, monitors, t, dir, events }) => {
		writeFileSync(join(dir, "pid"), String(process.pid));
		poller.startPoller({ procId: "job", dir, name: "job", target: t, ...effectiveAlerts({}) });
		await monitors.createForProcess(t, "job", [{ pattern: "nomatch" }]);
		await assert.rejects(killProcess({ poller, monitors }, t, "job"), /cannot verify/);
		assert.ok(poller.has("job")); assert.equal(monitors.list().length, 1); assert.deepEqual(events, ["started", "started"]);
		assert.ok(!existsSync(join(dir, "cancelled")));
	});
});
