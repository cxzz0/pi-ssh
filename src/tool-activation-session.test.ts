import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createToolActivation } from "./tool-activation";

// Exercise Pi's real transcript replay, not just an artificial active array.
// A slash command simulates successful connection without making an SSH or model call.
test("a successful connect repairs SSH tool selection restored from a disconnected transcript", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-ssh-loadout-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const manager = SessionManager.inMemory(cwd);
	const bashTool = { name: "ssh_bash", description: "Test remote command tool", parameters: Type.Object({}) };
	const readTool = { name: "read", description: "Local read", parameters: Type.Object({ path: Type.String() }) };
	manager.appendMessage({ role: "system", content: "", timestamp: 1, toolsAdded: [readTool, bashTool] });
	manager.appendMessage({ role: "system", content: "", timestamp: 2, toolsRemoved: [{ name: "ssh_bash" }] });
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noSkills: true, noContextFiles: true,
		extensionFactories: [(pi) => {
			for (const name of ["ssh_bash", "ssh_write"]) {
				pi.registerTool({ ...bashTool, name, label: name, async execute() { return { content: [], details: undefined }; } });
			}
			const activation = createToolActivation(pi);
			pi.on("session_start", () => activation.update(false));
			pi.registerCommand("test-connect", {
				description: "Apply successful-connect selection",
				handler: async () => activation.update(true, { recoverEmpty: true }),
			});
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, sessionManager: manager, settingsManager, resourceLoader, excludeTools: ["ssh_write"],
	});
	t.after(() => session.dispose());
	// Check replay before the extension has a chance to hide and snapshot anything.
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	await session.bindExtensions({});
	await session.prompt("/test-connect");
	assert.deepEqual(session.getActiveToolNames(), ["read", "ssh_bash"]);
});
