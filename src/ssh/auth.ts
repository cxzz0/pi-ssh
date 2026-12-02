// Local SSH authentication. Credentials never become tool parameters, SSH
// arguments, environment values, profiles or plaintext files.
import { spawn, type SpawnOptions } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSshExecutable } from "./client";

type AuthMode = "key" | "password";
type AuthPolicy = AuthMode | "prefer-key";
export interface PassphraseRequest {
	remote: string;
	prompt: string;
	retry: boolean;
	signal: AbortSignal;
	mode?: AuthMode;
}
export type PassphrasePrompt = (request: PassphraseRequest) => Promise<string | undefined>;
export interface HostKeyRequest {
	remote: string;
	algorithm: string;
	fingerprint: string;
	signal: AbortSignal;
}
export type HostKeyPrompt = (request: HostKeyRequest) => Promise<boolean>;
export interface SshAuthOptions {
	prompt?: PassphrasePrompt;
	confirmHost?: HostKeyPrompt;
	preferKey?: boolean;
	signal?: AbortSignal;
	reuseFrom?: string;
}

export function isKeyPassphrasePrompt(prompt: string): boolean {
	return /^Enter passphrase for (?:key )?['"].+['"]:\s*$/s.test(prompt) || /^Enter passphrase:\s*$/.test(prompt);
}

function isPasswordPrompt(prompt: string): boolean {
	return /^[^\s\p{C}]+@[^\s\p{C}]+['’]s password: ?$/u.test(prompt);
}

type HostKey = Pick<HostKeyRequest, "algorithm" | "fingerprint">;
type Invocation = {
	used: Set<string>;
	onPrompt?: (waiting: boolean) => void;
	hostKey?: HostKey;
	finishHostKey?: (key?: HostKey) => void;
};

function hostKeyFromPrompt(prompt: string): HostKey | undefined {
	if (!/Are you sure you want to continue connecting \(yes\/no(?:\/\[fingerprint\])?\)\?\s*$/.test(prompt)) return undefined;
	const match = /(?:^|\n)([A-Za-z0-9-]+) key fingerprint is (SHA256:[A-Za-z0-9+/]{43})\./.exec(prompt);
	if (match) return { algorithm: match[1], fingerprint: match[2] };
}

const HELPER = String.raw`const net = require('node:net');
const prompt = process.argv[2] || '';
const hint = process.env.SSH_ASKPASS_PROMPT || '';
const socket = net.createConnection(process.env.PI_SSH_ASKPASS_PIPE);
let input = '';
socket.setEncoding('utf8');
socket.on('connect', () => socket.write(JSON.stringify({token: process.env.PI_SSH_ASKPASS_TOKEN, invocation: process.env.PI_SSH_ASKPASS_INVOCATION, prompt, hint}) + '\n'));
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
	readonly invocations = new Map<string, Invocation>();
	readonly clients = new Set<Socket>();
	private queue: Promise<void> = Promise.resolve();
	private readonly policy: AuthPolicy;
	private passwordUsed = false;
	private sealed = false;
	private cancelled = false;
	private failure: string;
	private attempts = new Map<string, number>();
	private disposed = false;
	private server?: Server;
	private directory?: string;
	private endpoint = "";
	private helper = "";
	private token = randomBytes(32).toString("hex");
	private abortListener?: () => void;

	constructor(readonly remote: string, private prompt?: PassphrasePrompt, private signal?: AbortSignal, private confirmHost?: HostKeyPrompt, preferKey?: boolean) {
		this.policy = !confirmHost ? "key" : preferKey ? "prefer-key" : "password";
		this.failure = this.mode === "password" ? "SSH password login cancelled." : "SSH private-key unlock cancelled.";
		this.abortListener = () => { this.cancelled = true; this.controller.abort(); };
		signal?.addEventListener("abort", this.abortListener, { once: true });
		if (signal?.aborted) this.abortListener();
	}

	get mode(): AuthMode {
		return this.policy === "password" || this.passwordUsed ? "password" : "key";
	}

	private get activePolicy(): AuthPolicy {
		// Independent SSH sessions must reuse the method that actually worked.
		return this.sealed || this.passwordUsed ? this.mode : this.policy;
	}

	get canSupplyPassword(): boolean {
		return !this.sealed || process.platform === "win32";
	}

	get windowsHostKeyRelay(): boolean {
		return !!this.confirmHost && !this.sealed && process.platform === "win32";
	}

	get args(): string[] {
		if (this.policy === "key") return ["-o", "BatchMode=no", "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no", "-o", "PreferredAuthentications=publickey"];
		const policy = this.activePolicy;
		const preferred = policy === "prefer-key" ? "publickey,password" : policy === "key" ? "publickey" : "password";
		return [
			"-o", `BatchMode=${policy === "key" || this.canSupplyPassword ? "no" : "yes"}`,
			"-o", `PasswordAuthentication=${policy === "key" ? "no" : "yes"}`, "-o", "KbdInteractiveAuthentication=no",
			...(policy === "password" ? ["-o", "PubkeyAuthentication=no"] : []),
			"-o", `PreferredAuthentications=${preferred}`, "-o", "NumberOfPasswordPrompts=3",
			"-o", `StrictHostKeyChecking=${this.sealed ? "yes" : "ask"}`,
			"-o", "FingerprintHash=sha256", "-o", "UpdateHostKeys=no", "-o", "VerifyHostKeyDNS=no",
			...(this.windowsHostKeyRelay ? ["-o", "LogLevel=DEBUG1"] : []),
			// The password is for the direct target, never for an SSH proxy or jump host.
			"-o", "ProxyCommand=none", "-o", "ProxyJump=none",
		];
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
			let request: { token?: string; invocation?: string; prompt?: string; hint?: string };
			try { request = JSON.parse(text.slice(0, text.indexOf("\n"))); }
			catch { client.destroy(); return; }
			if (!request || typeof request !== "object" || Array.isArray(request)) { client.destroy(); return; }
			const token = Buffer.from(typeof request.token === "string" ? request.token : "");
			const expected = Buffer.from(this.token);
			if (token.length !== expected.length || !timingSafeEqual(token, expected)
				|| typeof request.invocation !== "string" || !this.invocations.has(request.invocation)
				|| typeof request.prompt !== "string" || typeof request.hint !== "string") {
				client.end('{}\n'); return;
			}
			const { invocation, prompt, hint } = request as { invocation: string; prompt: string; hint: string };
			const hostQuestion = !!this.confirmHost && (!hint || hint === "confirm") && prompt.startsWith("The authenticity of host ");
			const policy = this.activePolicy;
			const mode = hint ? undefined
				: policy !== "password" && isKeyPassphrasePrompt(prompt) ? "key"
				: policy !== "key" && isPasswordPrompt(prompt) ? "password" : undefined;
			if (!hostQuestion && !mode) { client.end('{}\n'); return; }
			// Serialize prompts, including overlapping tool/heartbeat requests.
			this.queue = this.queue.then(async () => {
				if (client.destroyed) return;
				const value = mode ? await this.answer(invocation, prompt, mode) : await this.answerHostKey(invocation, prompt);
				if (!client.destroyed) client.end(JSON.stringify(value === undefined ? {} : { value }) + "\n");
			}).catch(() => { if (!client.destroyed) client.end('{}\n'); });
		});
	}

	private forget(prompt: string): void {
		this.cache.get(prompt)?.fill(0);
		this.cache.delete(prompt);
	}

	private failAfterRetries(mode: AuthMode): void {
		this.cancelled = true;
		this.failure = mode === "password" ? "SSH password login failed after 3 attempts." : "SSH private-key unlock failed after 3 attempts.";
	}

	private async answerHostKey(invocation: string, question: string): Promise<string | undefined> {
		const request = this.invocations.get(invocation);
		if (!request || !this.confirmHost || this.disposed || this.cancelled) return undefined;
		let hostKey = hostKeyFromPrompt(question);
		// Windows OpenSSH with a .cmd askpass keeps only the first line of the
		// question. Recover the key from the same ssh process's negotiation log.
		if (!hostKey && this.windowsHostKeyRelay && /^The authenticity of host [^\r\n]+ can't be established\.$/.test(question)) {
			hostKey = request.hostKey ?? await new Promise<HostKey | undefined>((resolve) => {
				const timer = setTimeout(() => request.finishHostKey?.(), 1000);
				request.finishHostKey = (key) => { clearTimeout(timer); request.finishHostKey = undefined; resolve(key); };
			});
		}
		if (!hostKey || !this.confirmHost || this.disposed || this.cancelled || !this.invocations.has(invocation)) return undefined;
		request.onPrompt?.(true);
		let confirmed = false;
		try { confirmed = await this.confirmHost({ ...hostKey, remote: this.remote, signal: this.controller.signal }); }
		catch { /* fail closed */ }
		finally { request.onPrompt?.(false); }
		// Return the actual fingerprint, not "yes": OpenSSH independently
		// compares it with the key it negotiated before trusting the host.
		if (confirmed && !this.controller.signal.aborted) return hostKey.fingerprint;
		this.cancelled = true;
		this.failure = "SSH host key was not confirmed; no password was sent.";
	}

	private async answer(invocation: string, prompt: string, mode: AuthMode): Promise<string | undefined> {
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
		if (attempts >= 3) {
			if (mode !== "key" || this.activePolicy !== "prefer-key") this.failAfterRetries(mode);
			return undefined;
		}
		this.attempts.set(prompt, attempts + 1);
		let value: string | undefined;
		request.onPrompt?.(true);
		try { value = await this.prompt({ remote: this.remote, prompt, retry: retry || attempts > 0, signal: this.controller.signal, mode }); }
		catch { value = undefined; }
		finally { request.onPrompt?.(false); }
		if (value === undefined || this.controller.signal.aborted) {
			this.cancelled = true;
			this.failure = mode === "password" ? "SSH password login cancelled." : "SSH private-key unlock cancelled.";
			return undefined;
		}
		if (!this.invocations.has(invocation) || /[\r\n\0]/.test(value)) return undefined;
		if (mode === "password") this.passwordUsed = true;
		this.cache.set(prompt, Buffer.from(value));
		return value;
	}

	seal(): void {
		this.sealed = true;
		this.prompt = undefined;
		this.confirmHost = undefined;
		for (const prompt of this.cache.keys()) {
			if (this.mode === "password" ? !this.canSupplyPassword || !isPasswordPrompt(prompt) : isPasswordPrompt(prompt)) this.forget(prompt);
		}
		this.attempts.clear();
		if (this.abortListener) this.signal?.removeEventListener("abort", this.abortListener);
		this.signal = undefined;
	}

	prepare(onPrompt?: (waiting: boolean) => void): PreparedAuth {
		if (this.mode === "password" && !this.canSupplyPassword) return { finish() {} };
		const invocation = randomBytes(16).toString("hex");
		const request: Invocation = { used: new Set(), onPrompt };
		this.invocations.set(invocation, request);
		let partial = "";
		return {
			observeStderr: this.windowsHostKeyRelay ? (chunk) => {
				if (request.hostKey) return;
				const lines = (partial + chunk.toString()).split("\n");
				partial = (lines.pop() ?? "").slice(-1024);
				for (const line of lines) {
					const key = /^debug1: Server host key: ([A-Za-z0-9@._-]+) (SHA256:[A-Za-z0-9+/]{43})\r?$/.exec(line);
					if (!key) continue;
					request.hostKey = { algorithm: key[1], fingerprint: key[2] };
					request.finishHostKey?.(request.hostKey);
					break;
				}
			} : undefined,
			env: {
				SSH_ASKPASS: this.helper, SSH_ASKPASS_REQUIRE: "force", SSH_ASKPASS_PROMPT: "", DISPLAY: process.env.DISPLAY || "pi-ssh",
				PI_SSH_ASKPASS_NODE: process.execPath, PI_SSH_ASKPASS_HELPER: join(this.directory!, "helper.cjs"),
				PI_SSH_ASKPASS_PIPE: this.endpoint, PI_SSH_ASKPASS_TOKEN: this.token, PI_SSH_ASKPASS_INVOCATION: invocation,
			},
			finish: (success) => {
				if (!this.invocations.delete(invocation)) return;
				request.finishHostKey?.();
				if (!success && this.prompt) for (const prompt of request.used) {
					this.forget(prompt);
					const mode = isPasswordPrompt(prompt) ? "password" : "key";
					if (!this.cancelled && mode === this.mode && (this.attempts.get(prompt) ?? 0) >= 3) this.failAfterRetries(mode);
				}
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
		for (const request of this.invocations.values()) request.finishHostKey?.();
		this.invocations.clear();
		for (const client of this.clients) client.destroy();
		if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
		if (this.directory) await rm(this.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	}
}

interface PreparedAuth {
	env?: NodeJS.ProcessEnv;
	observeStderr?: (chunk: Buffer) => void;
	finish: (success: boolean) => void;
}

const sessions = new Map<string, AuthSession>();
export async function createSshAuth(id: string, remote: string, opts: SshAuthOptions = {}): Promise<void> {
	const source = opts.reuseFrom ? sessions.get(opts.reuseFrom) : undefined;
	const previous = (!opts.confirmHost || opts.preferKey) && source?.mode === "key" ? source : undefined;
	if (opts.confirmHost && !opts.prompt) throw new Error("SSH password login requires a local masked input.");
	if (!opts.prompt && !previous) return;
	const session = new AuthSession(remote, opts.prompt, opts.signal, opts.confirmHost, opts.preferKey);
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
	return (id ? sessions.get(id)?.args : undefined) ?? [];
}
export function usesPasswordAuth(id?: string): boolean { return !!id && sessions.get(id)?.mode === "password"; }
export function usesWindowsHostKeyRelay(id?: string): boolean { return !!id && !!sessions.get(id)?.windowsHostKeyRelay; }
export function prepareSshAuth(id?: string, onPrompt?: (waiting: boolean) => void): PreparedAuth {
	return (id ? sessions.get(id)?.prepare(onPrompt) : undefined) ?? { finish() {} };
}
export function spawnSsh(args: string[], options: SpawnOptions, id?: string, onPrompt?: (waiting: boolean) => void) {
	const auth = prepareSshAuth(id, onPrompt);
	const child = spawn(resolveSshExecutable(), [...sshAuthArgs(id), ...args], {
		...options, windowsHide: true, env: { ...process.env, ...options.env, ...auth.env },
	});
	if (auth.observeStderr) child.stderr?.on("data", auth.observeStderr);
	child.once("error", () => auth.finish(false));
	child.once("close", (code, signal) => auth.finish(code !== null && code !== 255 && !signal));
	return child;
}
