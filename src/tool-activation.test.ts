import assert from "node:assert/strict";
import { test } from "node:test";
import { CONNECTION_TOOLS, createToolActivation, formatSshToolSelection } from "./tool-activation";

function fixture(initial: readonly string[], all: readonly { name: string; exposure?: string }[] = CONNECTION_TOOLS.map((name) => ({ name }))) {
	let active = [...initial];
	let updates = 0;
	return {
		getActiveTools: () => active,
		getAllTools: () => all,
		setActiveTools: (names: string[]) => { active = names; updates++; },
		updates: () => updates,
	};
}

const local = ["read", "fffind", "ffgrep", "ssh_connect", "ssh_status"];

test("disconnect hides SSH tools and normal connect preserves per-tool selections", () => {
	const pi = fixture([...local, ...CONNECTION_TOOLS]);
	const { update } = createToolActivation(pi);
	update(false);
	assert.deepEqual(pi.getActiveTools(), local);
	update(false);
	assert.equal(pi.updates(), 1, "no loadout mutation while already disconnected");
	pi.getActiveTools().push("other_extension");
	update(true, { recoverEmpty: true });
	assert.deepEqual(pi.getActiveTools(), [...local, "other_extension", ...CONNECTION_TOOLS]);
	pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "ssh_grep"));
	update(false);
	update(true, { recoverEmpty: true });
	assert.ok(!pi.getActiveTools().includes("ssh_grep"));
});

test("connect repairs a resumed empty SSH loadout without overriding tool exclusions", () => {
	const pi = fixture(local, CONNECTION_TOOLS.filter((name) => name !== "ssh_write").map((name) => ({
		name,
		exposure: name === "ssh_secret_write" ? "hidden" : "direct",
	})));
	const { update } = createToolActivation(pi);
	// A fresh extension instance sees the disconnected selection replayed by Pi.
	update(false);
	assert.equal(pi.updates(), 0);
	update(true, { recoverEmpty: true });
	assert.ok(pi.getActiveTools().includes("ssh_bash"));
	assert.ok(!pi.getActiveTools().includes("ssh_write"));
	assert.ok(!pi.getActiveTools().includes("ssh_secret_write"));
	assert.deepEqual(pi.getActiveTools().slice(0, local.length), local);
	update(true, { recoverEmpty: true });
	assert.equal(pi.updates(), 1);
});

test("manual recovery restores a partial selection; status distinguishes inactive and missing tools", () => {
	const pi = fixture([...local, "ssh_read", "codemode"]);
	const { update, restore } = createToolActivation(pi);
	update(false);
	update(true, { recoverEmpty: true });
	assert.ok(!pi.getActiveTools().includes("ssh_bash"), "an existing nonempty selection is respected");
	assert.match(formatSshToolSelection(pi), /ssh_bash is inactive.*restoreTools:true/);
	restore();
	assert.match(formatSshToolSelection(pi), /ssh_bash is selected.*tools\.ssh_bash via codemode/);
	assert.ok(pi.getActiveTools().includes("read"));
	assert.match(formatSshToolSelection(fixture(local, [])), /ssh_bash is not registered.*Reconnecting will not register it/);
});
