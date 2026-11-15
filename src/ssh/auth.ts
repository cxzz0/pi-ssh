// Local-only key unlocking. Passphrases never become tool parameters, SSH
// arguments, environment values, profiles or plaintext files.
import { spawn, type SpawnOptions } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSshExecutable } from "./client";

export interface PassphraseRequest {
	remote: string;
	prompt: string;
	retry: boolean;
	signal: AbortSignal;
}
export type PassphrasePrompt = (request: PassphraseRequest) => Promise<string | undefined>;
export interface SshAuthOptions {
	prompt?: PassphrasePrompt;
	signal?: AbortSignal;
	reuseFrom?: string;
}

// Only locally generated private-key prompts are supported. Never answer a
// server password, keyboard-interactive challenge or host-key confirmation.
export function isKeyPassphrasePrompt(prompt: string): boolean {
	return /^Enter passphrase for (?:key )?['"].+['"]:\s*$/s.test(prompt) || /^Enter passphrase:\s*$/.test(prompt);
}

const HELPER = String.raw`const net = require('node:net');
const prompt = process.argv[2] || '';
const socket = net.createConnection(process.env.PI_SSH_ASKPASS_PIPE);
let input = '';
socket.setEncoding('utf8');
socket.on('connect', () => socket.write(JSON.stringify({token: process.env.PI_SSH_ASKPASS_TOKEN, invocation: process.env.PI_SSH_ASKPASS_INVOCATION, prompt}) + '\n'));
socket.on('data', chunk => {
  input += chunk;
  if (input.length > 65536) process.exit(1);
  if (!input.includes('\n')) return;
  try {
    const reply = JSON.parse(input.slice(0, input.indexOf('\n')));
    if (typeof reply.value !== 'string') process.exit(1);
    process.stdout.write(reply.value + '\n', () => process.exit(0));
  } catch { process.exit(1); }
});
socket.on('error', () => process.exit(1));
socket.on('end', () => process.exit(1));
`;

class AuthSession {
	readonly controller = new AbortController();
	readonly cache = new Map<string, Buffer>();
	readonly invocations = new Map<string, { used: Set<string>; onPrompt?: (waiting: boolean) => void }>();
	readonly clients = new Set<Socket>();
	private queue: Promise<void> = Promise.resolve();
	private cancelled = false;
	private failure = "SSH private-key unlock cancelled.";
	private attempts = new Map<string, number>();
	private disposed = false;
	private server?: Server;
	private directory?: string;
	private endpoint = "";
	private helper = "";
	private token = randomBytes(32).toString("hex");
	private abortListener?: () => void;

	constructor(readonly remote: string, private prompt?: PassphrasePrompt, private signal?: AbortSignal) {
		this.abortListener = () => { this.cancelled = true; this.controller.abort(); };
		signal?.addEventListener("abort", this.abortListener, { once: true });
		if (signal?.aborted) this.abortListener();
	}

	assertActive(): void {
		if (this.cancelled) throw new Error(this.failure);
	}

	async start(): Promise<void> {
		this.directory = await mkdtemp(join(tmpdir(), "pi-ssh-auth-"));
		await chmod(this.directory, 0o700);
		const script = join(this.directory, "helper.cjs");
		await writeFile(script, HELPER, { mode: 0o600 });
		this.helper = join(this.directory, process.platform === "win32" ? "askpass.cmd" : "askpass");
		// These launchers contain paths only, never a passphrase. The reply
		// travels over the authenticated local pipe directly to ssh's helper.
		await writeFile(this.helper, process.platform === "win32"
			? '@echo off\r\n"%PI_SSH_ASKPASS_NODE%" "%PI_SSH_ASKPASS_HELPER%" %*\r\n'
			: '#!/bin/sh\nexec "$PI_SSH_ASKPASS_NODE" "$PI_SSH_ASKPASS_HELPER" "$@"\n', { mode: 0o700 });
		this.endpoint = process.platform === "win32" ? `\\\\.\\pipe\\pi-ssh-askpass-${randomBytes(16).toString("hex")}` : join(this.directory, "socket");
		this.server = createServer((client) => this.accept(client));
		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(this.endpoint, () => { this.server!.off("error", reject); resolve(); });
		});
		this.server.on("error", () => { this.cancelled = true; this.controller.abort(); });
		this.server.unref();
	}

	private accept(client: Socket): void {
		this.clients.add(client);
		client.once("close", () => this.clients.delete(client));
		client.on("error", () => {});
		client.setEncoding("utf8");
		let text = "";
		let handled = false;
		client.on("data", (chunk) => {
			if (handled) return;
			text += chunk;
			if (text.length > 16384) { client.destroy(); return; }
			if (!text.includes("\n")) return;
			handled = true;
			let request: { token?: string; invocation?: string; prompt?: string };
			try { request = JSON.parse(text.slice(0, text.indexOf("\n"))); }
			catch { client.destroy(); return; }
			const token = Buffer.from(typeof request.token === "string" ? request.token : "");
			const expected = Buffer.from(this.token);
			if (token.length !== expected.length || !timingSafeEqual(token, expected)
				|| typeof request.invocation !== "string" || !this.invocations.has(request.invocation)
				|| typeof request.prompt !== "string" || !isKeyPassphrasePrompt(request.prompt)) {
				client.end('{}\n'); return;
			}
			const { invocation, prompt } = request as { invocation: string; prompt: string };
			// Serialize prompts, including overlapping tool/heartbeat requests.
			this.queue = this.queue.then(async () => {
				const value = await this.answer(invocation, prompt);
				if (!client.destroyed) client.end(JSON.stringify(value === undefined ? {} : { value }) + "\n");
			}).catch(() => { if (!client.destroyed) client.end('{}\n'); });
		});
	}

	private forget(prompt: string): void {
		this.cache.get(prompt)?.fill(0);
		this.cache.delete(prompt);
	}

	private async answer(invocation: string, prompt: string): Promise<string | undefined> {
		const request = this.invocations.get(invocation);
		if (!request || this.disposed || this.cancelled) return undefined;
		const { used } = request;
		const retry = used.has(prompt);
		if (retry) this.forget(prompt); // ssh requested it again: the previous answer was wrong.
		used.add(prompt);
		const cached = this.cache.get(prompt);
		if (cached) return cached.toString();
		if (!this.prompt) return undefined; // Background operations never open dialogs.
		const attempts = this.attempts.get(prompt) ?? 0;
		if (attempts >= 3) { this.cancelled = true; this.failure = "SSH private-key unlock failed after 3 attempts."; return undefined; }
		this.attempts.set(prompt, attempts + 1);
		let value: string | undefined;
		request.onPrompt?.(true);
		try { value = await this.prompt({ remote: this.remote, prompt, retry: retry || attempts > 0, signal: this.controller.signal }); }
		catch { value = undefined; }
		finally { request.onPrompt?.(false); }
		if (value === undefined || this.controller.signal.aborted) { this.cancelled = true; return undefined; }
		if (/[\r\n\0]/.test(value)) return undefined;
		this.cache.set(prompt, Buffer.from(value));
		return value;
	}

	seal(): void {
		this.prompt = undefined;
		this.attempts.clear();
		if (this.abortListener) this.signal?.removeEventListener("abort", this.abortListener);
		this.signal = undefined;
	}

	prepare(onPrompt?: (waiting: boolean) => void): { env: NodeJS.ProcessEnv; finish: (success: boolean) => void } {
		const invocation = randomBytes(16).toString("hex");
		this.invocations.set(invocation, { used: new Set(), onPrompt });
		return {
			env: {
				SSH_ASKPASS: this.helper, SSH_ASKPASS_REQUIRE: "force", DISPLAY: process.env.DISPLAY || "pi-ssh",
				PI_SSH_ASKPASS_NODE: process.execPath, PI_SSH_ASKPASS_HELPER: join(this.directory!, "helper.cjs"),
				PI_SSH_ASKPASS_PIPE: this.endpoint, PI_SSH_ASKPASS_TOKEN: this.token, PI_SSH_ASKPASS_INVOCATION: invocation,
			},
			finish: (success) => {
				const request = this.invocations.get(invocation);
				if (!success && this.prompt) for (const prompt of request?.used ?? []) {
					this.forget(prompt);
					if (!this.cancelled && (this.attempts.get(prompt) ?? 0) >= 3) {
						this.cancelled = true;
						this.failure = "SSH private-key unlock failed after 3 attempts.";
					}
				}
				this.invocations.delete(invocation);
			},
		};
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.controller.abort();
		this.seal();
		for (const value of this.cache.values()) value.fill(0);
		this.cache.clear();
		this.invocations.clear();
		for (const client of this.clients) client.destroy();
		if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
		if (this.directory) await rm(this.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	}
}

const sessions = new Map<string, AuthSession>();
export async function createSshAuth(id: string, remote: string, opts: SshAuthOptions = {}): Promise<void> {
	const previous = opts.reuseFrom ? sessions.get(opts.reuseFrom) : undefined;
	if (!opts.prompt && !previous) return;
	const session = new AuthSession(remote, opts.prompt, opts.signal);
	if (previous) for (const [prompt, value] of previous.cache) session.cache.set(prompt, Buffer.from(value));
	try { await session.start(); sessions.set(id, session); }
	catch (e) { await session.dispose(); throw e; }
}
export function sealSshAuth(id: string): void { sessions.get(id)?.seal(); }
export async function disposeSshAuth(id: string): Promise<void> {
	const session = sessions.get(id);
	sessions.delete(id);
	await session?.dispose();
}
export function assertSshAuthActive(id?: string): void { if (id) sessions.get(id)?.assertActive(); }
export function sshAuthSignal(id?: string): AbortSignal | undefined { return id ? sessions.get(id)?.controller.signal : undefined; }
export function sshAuthArgs(id?: string): string[] {
	return id && sessions.has(id)
		? ["-o", "BatchMode=no", "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no", "-o", "PreferredAuthentications=publickey"] : [];
}
export function prepareSshAuth(id?: string, onPrompt?: (waiting: boolean) => void): { env?: NodeJS.ProcessEnv; finish: (success: boolean) => void } {
	return (id ? sessions.get(id)?.prepare(onPrompt) : undefined) ?? { finish() {} };
}
export function spawnSsh(args: string[], options: SpawnOptions, id?: string, onPrompt?: (waiting: boolean) => void) {
	const auth = prepareSshAuth(id, onPrompt);
	const child = spawn(resolveSshExecutable(), [...sshAuthArgs(id), ...args], {
		...options, windowsHide: true, env: { ...process.env, ...options.env, ...auth.env },
	});
	child.once("error", () => auth.finish(false));
	child.once("close", (code, signal) => auth.finish(code !== null && code !== 255 && !signal));
	return child;
}
