import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import extension from "../index";
import { shQuote } from "../utils";
import { resolveSshExecutable } from "./client";
import { createSshAuth, disposeSshAuth, sealSshAuth } from "./auth";
import { resolveTarget } from "./target";
import { runRemoteCommand, runSsh } from "./transport";

// Real Windows OpenSSH -> disposable WSL sshd. Only temporary host/client keys
// and a private authorized_keys fixture are used; the user's keys/config and
// Windows ssh-agent service are never modified.
test("encrypted Windows key: masked prompt, wrong/correct retry, independent sessions, transfer, tunnel and reconnect without an agent", {
	skip: process.platform !== "win32" || !process.env.PI_SSH_WINDOWS_TARGET ? "Opt in on Windows with PI_SSH_WINDOWS_TARGET=wsl; WSL needs /usr/sbin/sshd" : false,
	timeout: 120_000,
}, async (t) => {
	const bootstrap = await resolveTarget(process.env.PI_SSH_WINDOWS_TARGET!);
	const local = await mkdtemp(join(tmpdir(), "pi-ssh-encrypted-wsl-"));
	t.after(() => rm(local, { recursive: true, force: true }));
	const made = await runRemoteCommand(bootstrap, "mktemp -d /tmp/pi-ssh-encrypted-XXXXXXXX", { login: false });
	assert.equal(made.code, 0, made.stderr.toString());
	const remote = made.stdout.toString().trim();
	assert.match(remote, /^\/tmp\/pi-ssh-encrypted-[A-Za-z0-9]+$/);
	let pid = 0;
	t.after(async () => {
		await runRemoteCommand(bootstrap, `${pid ? `if [ -r /proc/${pid}/cmdline ] && tr '\\0' ' ' < /proc/${pid}/cmdline | grep -Fq -- ${shQuote(remote)}; then kill ${pid}; fi; ` : ""}rm -rf -- ${shQuote(remote)}`, { login: false });
	});
	const key = join(local, "encrypted key & 密钥");
	const passphrase = 'synthetic test & % ^ " \' 秘密 \\ end';
	execFileSync(join(dirname(resolveSshExecutable()), "ssh-keygen.exe"), ["-q", "-t", "ed25519", "-N", passphrase, "-f", key]);
	const publicKey = await readFile(`${key}.pub`, "utf8");
	const uploaded = await runRemoteCommand(bootstrap, `cat > ${shQuote(`${remote}/authorized_keys`)}`, { stdin: publicKey, login: false });
	assert.equal(uploaded.code, 0, uploaded.stderr.toString());
	const info = await runRemoteCommand(bootstrap, "id -un; python3 -c 'import socket; s=socket.socket(); s.bind((\"127.0.0.1\",0)); print(s.getsockname()[1]); s.close()'", { login: false });
	assert.equal(info.code, 0, info.stderr.toString());
	const [user, rawPort] = info.stdout.toString().trim().split("\n");
	const port = Number(rawPort);
	assert.ok(port > 0 && port < 65536);
	const serverConfig = `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${remote}/host\nPidFile ${remote}/server.pid\nAuthorizedKeysFile ${remote}/authorized_keys\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowTcpForwarding yes\nLogLevel ERROR\n`;
	const configured = await runRemoteCommand(bootstrap, `ssh-keygen -q -t ed25519 -N '' -f ${shQuote(`${remote}/host`)} && cat > ${shQuote(`${remote}/sshd_config`)}`, { stdin: serverConfig, login: false });
	assert.equal(configured.code, 0, configured.stderr.toString());
	const started = await runRemoteCommand(bootstrap, `nohup /usr/sbin/sshd -D -e -f ${shQuote(`${remote}/sshd_config`)} < /dev/null > ${shQuote(`${remote}/server.log`)} 2>&1 & printf '%s' "$!"`, { login: false });
	assert.equal(started.code, 0, started.stderr.toString());
	pid = Number(started.stdout.toString().trim());
	assert.ok(pid > 0);
	await new Promise((resolve) => setTimeout(resolve, 500));
	const alive = await runRemoteCommand(bootstrap, `kill -0 ${pid} || { cat ${shQuote(`${remote}/server.log`)}; exit 1; }`, { login: false });
	assert.equal(alive.code, 0, alive.stdout.toString() || alive.stderr.toString());

	const config = join(local, "ssh config with spaces");
	const configPath = (path: string) => path.replaceAll("\\", "/");
	await writeFile(config, `Host encrypted-test\n HostName 127.0.0.1\n User ${user}\n Port ${port}\n IdentityFile "${configPath(key)}"\n IdentitiesOnly yes\n IdentityAgent none\n StrictHostKeyChecking accept-new\n UserKnownHostsFile "${configPath(join(local, "known_hosts"))}"\n`);
	// With the agent disabled for this connection, the old implementation fails.
	const locked = await runSsh(["-F", config, "-o", "BatchMode=yes", "--", "encrypted-test", "true"]);
	assert.equal(locked.code, 255);
	assert.match(locked.stderr.toString(), /Permission denied/);
	const timeoutAuth = `${local}/timeout-auth`;
	await createSshAuth(timeoutAuth, "encrypted-test", { prompt: async () => {
		await new Promise((resolve) => setTimeout(resolve, 1500));
		return passphrase;
	} });
	t.after(() => disposeSshAuth(timeoutAuth));
	const delayed = await runSsh(["-F", config, "--", "encrypted-test", "true"], { authId: timeoutAuth, timeout: 1 });
	assert.equal(delayed.code, 0, "local input time must not consume the SSH operation timeout");
	sealSshAuth(timeoutAuth);
	const timedOut = await runSsh(["-F", config, "--", "encrypted-test", "sleep 3"], { authId: timeoutAuth, timeout: 1 });
	assert.equal(timedOut.timedOut, true, "network/command timeouts must remain effective");
	await disposeSshAuth(timeoutAuth);

	const tools = new Map<string, any>();
	const hooks = new Map<string, Function>();
	let active: string[] = [];
	extension({
		registerFlag() {}, registerCommand() {},
		registerTool(tool: any) { tools.set(tool.name, tool); active.push(tool.name); },
		on(name: string, handler: Function) { hooks.set(name, handler); },
		getFlag() {}, getAllTools: () => [...tools.values()], getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; }, sendMessage() {},
	} as any);
	let prompts = 0;
	let cancel = false;
	const notifications: string[] = [];
	const ctx = { mode: "tui", ui: {
		notify(text: string) { notifications.push(text); assert.ok(!text.includes(passphrase)); }, setStatus() {}, setWidget() {}, theme: { fg: (_color: string, text: string) => text },
		custom(factory: Function) {
			prompts++;
			return new Promise((resolve) => {
				const input = factory({ requestRender() {} }, this.theme, {}, resolve);
				input.handleInput(cancel ? "" : prompts === 1 ? "synthetic-wrong-answer" : passphrase);
				assert.ok(!input.render(100).join("\n").includes(passphrase), "masked UI must not render the passphrase");
				input.handleInput(cancel ? "\x1b" : "\r");
			});
		},
	} };
	await hooks.get("session_start")!({}, ctx);
	t.after(() => hooks.get("session_shutdown")!());
	const call = async (name: string, params: any) => {
		const result = await tools.get(name).execute("test", params, undefined, undefined, ctx);
		assert.ok(!JSON.stringify(result).includes(passphrase), "no passphrase in tool results");
		return result;
	};
	const destination = `-F "${config}" encrypted-test:${remote}`;
	await call("ssh_connect", { target: destination, heartbeatEnabled: true, heartbeatIntervalSeconds: 0.5, heartbeatTimeoutSeconds: 3 });
	assert.equal(prompts, 2, "incorrect passphrase must be retried, then cached after success");
	await call("ssh_write", { path: "file.txt", content: "encrypted-auth-works" });
	assert.match(JSON.stringify(await call("ssh_read", { path: "file.txt" })), /encrypted-auth-works/);
	assert.match(JSON.stringify(await call("ssh_bash", { command: "cat file.txt" })), /encrypted-auth-works/);
	await call("ssh_find", { pattern: "*.txt" });
	await call("ssh_grep", { pattern: "encrypted-auth-works" });
	const binary = Buffer.from([0, 255, 1, 128, 13, 10]);
	const source = join(local, "binary.bin");
	const download = join(local, "download.bin");
	await writeFile(source, binary);
	await call("ssh_push", { localPath: source, remotePath: "binary.bin" });
	await call("ssh_pull", { remotePath: "binary.bin", localPath: download });
	assert.deepEqual(await readFile(download), binary);

	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const localPort = (probe.address() as { port: number }).port;
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	await call("ssh_tunnel", { action: "open", localPort, remotePort: port, save: false });
	const banner = await new Promise<string>((resolve, reject) => {
		const socket = createConnection({ host: "127.0.0.1", port: localPort });
		socket.once("data", (data) => { socket.destroy(); resolve(data.toString()); });
		socket.once("error", reject);
		socket.setTimeout(5000, () => socket.destroy(new Error("forwarded SSH banner timeout")));
	});
	assert.match(banner, /^SSH-2\.0-/);
	await call("ssh_tunnel", { action: "close", localPort });
	await call("ssh_connect", { target: destination, fresh: true, heartbeatEnabled: false });
	assert.match(JSON.stringify(await call("ssh_bash", { command: "cat file.txt" })), /encrypted-auth-works/);
	assert.equal(prompts, 2, "subsequent sessions and reconnect must not ask again");
	assert.ok(!notifications.some((text) => /heartbeat lost/.test(text)), "heartbeats must use the unlocked key too");
	await call("ssh_disconnect", {});
	cancel = true;
	await assert.rejects(call("ssh_connect", { target: destination, heartbeatEnabled: false }), /private-key unlock cancelled/);
	assert.equal(prompts, 3, "disconnect must forget the credential; cancel must not loop");
});
