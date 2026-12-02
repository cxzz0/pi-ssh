import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import ssh2, { type Connection } from "ssh2";
import extension from "../index";
import { resolveSshExecutable } from "./client";

const password = 'synthetic secret & % ^ " \' 密码 \\ end';

type DashboardComponent = { render(width: number): string[]; handleInput(data: string): void };

async function tempHome(t: TestContext): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "pi-ssh-password-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	return home;
}

function extensionFixture(t: TestContext, home: string, mode = "tui", input: (message: string, component: any) => void = () => {}) {
	const commands = new Map<string, Function>();
	const tools = new Map<string, any>();
	const hooks = new Map<string, Function>();
	let active: string[] = [];
	let startup: string | undefined;
	const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const previous = process.env[homeVar];
	process.env[homeVar] = home;
	try {
		extension({
			registerFlag() {}, registerCommand(name: string, spec: any) { commands.set(name, spec.handler); },
			registerTool(tool: any) { tools.set(tool.name, tool); active.push(tool.name); },
			on(name: string, handler: Function) { hooks.set(name, handler); },
			getFlag: () => startup, getAllTools: () => [...tools.values()], getActiveTools: () => active,
			setActiveTools: (names: string[]) => { active = names; }, sendMessage() {},
		} as any);
	} finally {
		if (previous === undefined) delete process.env[homeVar];
		else process.env[homeVar] = previous;
	}
	const notices: string[] = [];
	const prompts: string[] = [];
	let editorText = "";
	let dashboard: DashboardComponent | undefined;
	const renderListeners = new Set<() => void>();
	const ctx = { mode, ui: {
		notify(text: string) { notices.push(text); }, setStatus() {}, setWidget() {}, theme: { fg: (_color: string, text: string) => text },
		setEditorText(text: string) { editorText = text; },
		custom(factory: Function, opts: any) {
			if (opts.overlay) return new Promise((resolve) => {
				dashboard = factory({ requestRender() { for (const listener of renderListeners) listener(); } }, this.theme, {}, resolve);
			});
			prompts.push(opts.blocked.message);
			return new Promise((resolve) => {
				const component = factory({ requestRender() {} }, this.theme, {}, resolve);
				input(opts.blocked.message, component);
			});
		},
	} };
	const command = (arg: string) => commands.get("ssh")!(arg, ctx) as Promise<void>;
	t.after(() => hooks.get("session_shutdown")!());
	return {
		notices, prompts, command,
		editorText: () => editorText,
		start: (arg?: string) => { startup = arg; return hooks.get("session_start")!({}, ctx); },
		openDashboard: (arg = "") => {
			const closed = command(arg);
			const view = dashboard;
			assert.ok(view);
			const text = () => view.render(100).join("\n");
			return {
				text, closed, press: (data: string) => view.handleInput(data),
				waitFor: (pattern: RegExp) => new Promise<void>((resolve, reject) => {
					const timer = setTimeout(() => {
						renderListeners.delete(check);
						reject(new Error(`Dashboard did not show ${pattern}: ${text()}`));
					}, 4000);
					function check() {
						if (!pattern.test(text())) return;
						clearTimeout(timer);
						renderListeners.delete(check);
						resolve();
					}
					renderListeners.add(check);
					check();
				}),
			};
		},
		call: (tool: string, params: any) => tools.get(tool).execute("test", params, undefined, undefined, ctx),
	};
}

async function sshServer(t: TestContext, port = 0, authorized?: ssh2.ParsedKey) {
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
	const parsedKey = ssh2.utils.parseKey(privateKey);
	assert.ok(!(parsedKey instanceof Error) && !Array.isArray(parsedKey));
	const fingerprint = `SHA256:${createHash("sha256").update(parsedKey.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
	const methods: string[] = [];
	const acceptedConnections = new Set<Connection>();
	let accepted = 0;
	let interactiveOnly = false;
	const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
		acceptedConnections.add(client);
		client.on("error", () => {});
		client.on("close", () => acceptedConnections.delete(client));
		client.on("authentication", (auth) => {
			methods.push(auth.method);
			if (auth.method === "password" && auth.username === "fixture" && auth.password === password && !interactiveOnly) {
				accepted++;
				auth.accept();
			} else if (authorized && auth.method === "publickey" && auth.username === "fixture" && auth.key.data.equals(authorized.getPublicSSH())
				&& (!auth.signature || (auth.blob && authorized.verify(auth.blob, auth.signature, auth.hashAlgo) === true))) {
				auth.accept();
			} else {
				// Reproduce sshd's real advertised method list; ssh2's type union omits GSSAPI.
				const mixed = ["publickey", "gssapi-keyex", "gssapi-with-mic", "password"] as Parameters<typeof auth.reject>[0];
				auth.reject(interactiveOnly ? ["keyboard-interactive"] : mixed);
			}
		});
		client.on("session", (accept) => {
			const session = accept();
			session.on("exec", (acceptExec, _reject, { command }) => {
				const channel = acceptExec();
				if (command.includes("$SHELL")) channel.write("/bin/bash\t/home/fixture\n");
				else if (command.includes("pwd -P")) channel.write("/home/fixture\n");
				else if (command.includes("password-works")) channel.write("password-works\n");
				channel.exit(0);
				channel.end();
			});
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
	});
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		for (const client of acceptedConnections) client.end();
		await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
	};
	t.after(stop);
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { fingerprint, port: address.port, methods, accepted: () => accepted, stop, requireInteractive: () => { interactiveOnly = true; } };
}

async function enableInDashboard(pi: ReturnType<typeof extensionFixture>): Promise<void> {
	const view = pi.openDashboard("settings");
	assert.match(view.text(), /Password login: Off/);
	view.press("\r");
	await view.waitFor(/Password login: On/);
	view.press("\x1b");
	view.press("q");
	await view.closed;
}

test("the /ssh dashboard defaults to Off, saves the switch, and offers password connect immediately", async (t) => {
	const home = await tempHome(t);
	const pi = extensionFixture(t, home);
	await pi.command("--password fixture@127.0.0.1");
	assert.match(pi.notices.at(-1)!, /disabled.*open \/ssh.*settings/i);
	assert.deepEqual(pi.prompts, []);
	await pi.command("--password=do-not-echo fixture@127.0.0.1");
	assert.doesNotMatch(pi.notices.at(-1)!, /do-not-echo/);

	const view = pi.openDashboard();
	assert.match(view.text(), /not connected[\s\S]*s settings/i);
	view.press("n");
	assert.doesNotMatch(view.text(), /connect with a password/i);
	view.press("\x1b");
	view.press("s");
	assert.match(view.text(), /Password login: Off/);
	view.press("\r");
	await view.waitFor(/Password login: On/);
	view.press("\x1b");
	view.press("n");
	assert.match(view.text(), /connect with a password/i);
	view.press("\x1b[B");
	view.press("\r");
	await view.closed;
	assert.equal(pi.editorText(), "/ssh --password ");
	assert.deepEqual(JSON.parse(await readFile(join(home, ".pi", "ssh-settings.json"), "utf8")), { passwordLogin: true });

	const restarted = extensionFixture(t, home);
	const reopened = restarted.openDashboard("settings");
	assert.match(reopened.text(), /Password login: On/);
	reopened.press("\x1b");
	reopened.press("q");
	await reopened.closed;
});

test("enabled password mode can only start in the local /ssh TUI", async (t) => {
	const home = await tempHome(t);
	const on = extensionFixture(t, home);
	await enableInDashboard(on);
	await on.start("--password fixture@127.0.0.1");
	assert.match(on.notices.at(-1)!, /only from the local \/ssh command/);
	await assert.rejects(on.call("ssh_connect", { target: "--password fixture@127.0.0.1" }), /only from the local \/ssh command/);
	assert.deepEqual(on.prompts, []);

	const rpc = extensionFixture(t, home, "rpc");
	await rpc.command("--password fixture@127.0.0.1");
	assert.match(rpc.notices.at(-1)!, /only from the local \/ssh command/);
	assert.deepEqual(rpc.prompts, []);
});

test("plain /ssh falls back to password on a mixed-method server; it verifies the host and reuses the connection", { timeout: 45_000 }, async (t) => {
	const root = await tempHome(t);
	const config = join(root, "ssh config");
	const knownHosts = join(root, "known_hosts");
	const paths = (p: string) => p.replaceAll("\\", "/");
	await writeFile(config, `Host *\n  GlobalKnownHostsFile none\n  UserKnownHostsFile "${paths(knownHosts)}"\n  IdentityAgent none\n  IdentityFile none\n`);
	const server = await sshServer(t);
	// A caller's permissive SSH setting must not override password mode's host check.
	const destination = `-F "${paths(config)}" -o StrictHostKeyChecking=no -p ${server.port} fixture@127.0.0.1`;
	let permitHost = false;
	let wrongOnce = true;
	let cancelPassword = false;
	let masked = false;
	let fingerprintShown = false;
	const pi = extensionFixture(t, root, "tui", (message, component) => {
		if (message.startsWith("Verify")) {
			fingerprintShown = component.render(100).join("\n").includes(server.fingerprint);
			component.handleInput("\r"); // Enter must not approve the fingerprint.
			component.handleInput(permitHost ? "y" : "n");
			return;
		}
		if (cancelPassword) { component.handleInput("\x1b"); return; }
		component.handleInput(wrongOnce ? "wrong-once" : password);
		masked = !component.render(100).join("\n").includes(password);
		wrongOnce = false;
		component.handleInput("\r");
	});
	await pi.start();
	await enableInDashboard(pi);

	await pi.command(`--password ${destination}`);
	assert.match(pi.notices.at(-1)!, /host key was not confirmed/);
	assert.ok(fingerprintShown, "fingerprint must match the real server key");
	assert.equal(server.methods.length, 0, "rejecting a host must stop before any authentication");
	assert.equal(pi.prompts.length, 1);

	permitHost = true;
	await pi.command(destination);
	assert.match(pi.notices.at(-1)!, /SSH connected:/);
	assert.ok(masked);
	assert.match(await readFile(knownHosts, "utf8"), /ssh-rsa/);
	assert.equal(pi.prompts.filter((msg) => msg.startsWith("Enter SSH password")).length, 2);
	const accepted = server.accepted();
	const result = await pi.call("ssh_bash", { command: "echo password-works" });
	assert.match(JSON.stringify(result), /password-works/);
	assert.ok(!JSON.stringify([result, pi.notices, pi.prompts]).includes(password));
	assert.equal(pi.prompts.length, 4);
	if (process.platform === "win32") assert.ok(server.accepted() > accepted, "independent Windows sessions authenticate with the memory cache");
	else assert.equal(server.accepted(), accepted, "Unix reuses its authenticated master");

	const settingsView = pi.openDashboard("settings");
	settingsView.press("\r");
	assert.match(settingsView.text(), /disconnects the password session/);
	settingsView.press("\x1b");
	assert.match(settingsView.text(), /Password login: On/);
	assert.doesNotMatch(settingsView.text(), /y confirm/);
	settingsView.press("\r");
	settingsView.press("\r");
	assert.match(settingsView.text(), /y confirm/, "Enter cannot accidentally confirm a disconnect");
	settingsView.press("y");
	await settingsView.waitFor(/Saved\. Password session disconnected/);
	assert.match(settingsView.text(), /Password login: Off/);
	settingsView.press("\x1b");
	assert.match(settingsView.text(), /not connected/);
	settingsView.press("q");
	await settingsView.closed;
	await pi.command(`--password ${destination}`);
	assert.match(pi.notices.at(-1)!, /password login is disabled/);
	const passwordAttempts = server.methods.filter((method) => method === "password").length;
	await pi.command(destination);
	assert.match(pi.notices.at(-1)!, /Permission denied \(publickey,gssapi-keyex,gssapi-with-mic,password\)\./);
	assert.match(pi.notices.at(-1)!, /server offers password authentication/);
	assert.doesNotMatch(pi.notices.at(-1)!, /Key authentication failed/);
	assert.equal(pi.prompts.length, 4);
	await enableInDashboard(pi);
	await assert.rejects(pi.call("ssh_connect", { target: destination }), /server offers password authentication/);
	assert.equal(server.methods.filter((method) => method === "password").length, passwordAttempts, "neither switch off nor agent connect attempts a password");
	assert.equal(pi.prompts.length, 4);

	const beforeProxiedConnect = server.methods.length;
	await pi.command(`-o ProxyCommand=pi-ssh-test-nonexistent-proxy ${destination}`);
	assert.doesNotMatch(pi.notices.at(-1)!, /SSH connected:/);
	assert.equal(server.methods.length, beforeProxiedConnect, "automatic fallback must not bypass a configured proxy");
	assert.equal(pi.prompts.length, 4);

	cancelPassword = true;
	await pi.command(`--password ${destination}`);
	assert.match(pi.notices.at(-1)!, /SSH password login cancelled/);
	assert.equal(pi.prompts.length, 5, "disconnect must forget the password but keep the trusted host key");

	server.requireInteractive();
	await pi.command(`--password ${destination}`);
	assert.doesNotMatch(pi.notices.at(-1)!, /SSH connected:/);
	assert.equal(pi.prompts.length, 5, "keyboard-interactive must not open a dialog");
	assert.ok(!server.methods.includes("keyboard-interactive"));

	await server.stop();
	const replacement = await sshServer(t, server.port);
	await pi.command(destination);
	assert.doesNotMatch(pi.notices.at(-1)!, /SSH connected:/);
	assert.equal(pi.prompts.length, 5, "a changed host key must be rejected, not offered for confirmation");
	assert.deepEqual(replacement.methods, []);
});

test("plain /ssh still prefers an accepted key with Password login enabled", { timeout: 25_000 }, async (t) => {
	const root = await tempHome(t);
	const config = join(root, "ssh config");
	const keyPath = join(root, "test private key");
	const knownHosts = join(root, "known_hosts");
	const paths = (p: string) => p.replaceAll("\\", "/");
	const keygen = process.platform === "win32" ? join(dirname(resolveSshExecutable()), "ssh-keygen.exe") : "ssh-keygen";
	execFileSync(keygen, ["-q", "-t", "ed25519", "-N", "", "-f", keyPath]);
	const parsed = ssh2.utils.parseKey(await readFile(`${keyPath}.pub`));
	assert.ok(!(parsed instanceof Error) && !Array.isArray(parsed));
	await writeFile(config, `Host *\n  GlobalKnownHostsFile none\n  UserKnownHostsFile "${paths(knownHosts)}"\n  IdentitiesOnly yes\n`);
	const server = await sshServer(t, 0, parsed);
	const destination = `-F "${paths(config)}" -i "${paths(keyPath)}" -p ${server.port} fixture@127.0.0.1`;
	const pi = extensionFixture(t, root, "tui", (message, component) => {
		if (message.startsWith("Verify")) component.handleInput("y");
		else component.handleInput("\x1b");
	});
	await pi.start();
	await enableInDashboard(pi);
	await pi.command(destination);
	assert.match(pi.notices.at(-1)!, /SSH connected:/, `SSH auth methods: ${server.methods.join(", ")}`);
	assert.equal(pi.prompts.length, 1, "only host verification is needed when the key works");
	assert.ok(server.methods.includes("publickey"));
	assert.ok(!server.methods.includes("password"));

	const settings = pi.openDashboard("settings");
	settings.press("\r");
	await settings.waitFor(/Password login: Off/);
	settings.press("\x1b");
	assert.match(settings.text(), /● connected/);
	settings.press("q");
	await settings.closed;
	assert.match(JSON.stringify(await pi.call("ssh_bash", { command: "echo password-works" })), /password-works/);
	await pi.command("off");
});
