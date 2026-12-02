// ---------------------------------------------------------------------------
// SSH transport: spawning ssh, ControlMaster options, remote command execution
// ---------------------------------------------------------------------------

import { unlink } from "node:fs/promises";
import type { RunOptions, RunResult, ShellKind, SshTarget } from "../types";
import { shQuote } from "../utils";
import { assertSshAuthActive, spawnSsh, sshAuthSignal, usesPasswordAuth, usesWindowsHostKeyRelay } from "./auth";
import {
	abortableSleep,
	backoffDelay,
	notifyReconnect,
	RECONNECT_MAX_ATTEMPTS,
	reconnectCtx,
} from "./reconnect";

export function runSsh(args: string[], opts?: RunOptions): Promise<RunResult> {
	opts = { ...opts, signal: opts?.signal ?? sshAuthSignal(opts?.authId) };
	return new Promise((resolve, reject) => {
		try { assertSshAuthActive(opts?.authId); }
		catch (error) { reject(error); return; }
		if (opts?.signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const hideFingerprintProbeLogs = usesWindowsHostKeyRelay(opts?.authId);
		const child = spawnSsh(args, { stdio: [opts?.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] }, opts?.authId, (waiting) => pauseForPrompt(waiting));
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let settled = false;
		let timedOut = false;
		child.stdout!.on("data", (d) => out.push(d));
		child.stderr!.on("data", (d) => err.push(d));
		let timer: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;
		const clearTimers = () => {
			if (timer) clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
		};
		const terminate = () => {
			child.kill("SIGTERM");
			if (!killTimer) {
				killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
				killTimer.unref?.();
			}
		};
		let remainingMs = (opts?.timeout ?? 0) * 1000;
		let timerStartedAt = 0;
		const startTimer = () => {
			if (remainingMs <= 0 || settled) return;
			timerStartedAt = Date.now();
			timer = setTimeout(() => { timedOut = true; terminate(); }, remainingMs);
		};
		// Pause the operation timeout only while the local user is entering a
		// credential or verifying a host key. Network/authentication still times out.
		const pauseForPrompt = (waiting: boolean) => {
			if (settled) return;
			if (waiting) {
				if (timer) { clearTimeout(timer); timer = undefined; remainingMs = Math.max(1, remainingMs - (Date.now() - timerStartedAt)); }
			} else startTimer();
		};
		startTimer();
		const onAbort = () => terminate();
		opts?.signal?.addEventListener("abort", onAbort, { once: true });
		child.on("error", (e) => {
			if (settled) return;
			settled = true;
			clearTimers();
			opts?.signal?.removeEventListener("abort", onAbort);
			reject(e);
		});
		child.on("close", (code, closeSignal) => {
			if (settled) return;
			settled = true;
			clearTimers();
			opts?.signal?.removeEventListener("abort", onAbort);
			try { assertSshAuthActive(opts?.authId); }
			catch (error) { reject(error); return; }
			const stderr = Buffer.concat(err);
			const detail = hideFingerprintProbeLogs
				? Buffer.from(stderr.toString().replace(/^debug[123]:[^\n]*\n?/gm, ""))
				: stderr;
			resolve({ code, signal: closeSignal, stdout: Buffer.concat(out), stderr: detail, timedOut });
		});
		if (opts?.stdin !== undefined) {
			child.stdin!.on("error", (e) => {
				if (settled) return;
				settled = true;
				clearTimers();
				opts?.signal?.removeEventListener("abort", onAbort);
				reject(e);
			});
			child.stdin!.end(opts.stdin);
		}
	});
}

export function supportsMultiplexing(platform: NodeJS.Platform = process.platform): boolean {
	return platform !== "win32";
}

/** Non-interactive defaults; a registered local auth context can override them at spawn time. */
export function baseSshOptions(socket: string, platform: NodeJS.Platform = process.platform): string[] {
	const common = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
	if (!supportsMultiplexing(platform)) return common;
	return [...common,
		"-o",
		"ControlMaster=auto",
		"-o",
		`ControlPath=${socket}`,
		"-o",
		"ControlPersist=600",
	];
}

export function sshConnArgs(t: SshTarget): string[] {
	return [...t.sshOptions, ...baseSshOptions(t.socket), "--", t.remote];
}

export function wrapForShell(kind: ShellKind, login: boolean, command: string): string {
	if (!login) return `bash -c ${shQuote(command)}`;
	if (kind === "zsh") return `zsh -ilc ${shQuote(`exec bash -c ${shQuote(command)}`)}`;
	return `bash -lc ${shQuote(command)}`;
}

export function remoteShell(t: SshTarget, command: string, login = true): string {
	return wrapForShell(t.shellKind, login, command);
}

export function sshFailureMessage(r: RunResult): string {
	if (r.timedOut) return "SSH timed out";
	if (r.signal) return `SSH terminated by signal ${r.signal}`;
	return `SSH failed (${r.code ?? "unknown"})`;
}

export function formatSshFailure(r: RunResult, platform: NodeJS.Platform = process.platform, passwordLogin = false): string {
	const detail = r.stderr.toString().trim() || r.stdout.toString().trim();
	let message = `${sshFailureMessage(r)}${detail ? `: ${detail}` : ""}`;
	if (r.code !== 255 || r.timedOut || r.signal) return message;
	const advertised = /Permission denied\s*\(([a-z0-9@._, \t-]+)\)\.?[ \t]*\r?$/im.exec(detail)?.[1];
	const methods = advertised?.toLowerCase().split(",").map((method) => method.trim());
	if (passwordLogin && methods) {
		message += methods.includes("password")
			? "\nPassword authentication failed. Use the remote account password in the local Pi prompt, not a private-key passphrase."
			: "\nThe server did not offer SSH password authentication.";
	} else if (methods?.includes("password")) {
		message += "\nThe server offers password authentication. Use /ssh --password user@host in the local Pi TUI to skip keys (Password login must be enabled in /ssh settings).";
	} else if (methods?.includes("publickey")) {
		message += "\nKey authentication failed. In interactive Pi, reconnect with /ssh to unlock an encrypted private key in the local masked prompt. In headless/RPC mode, preload the key in the selected client's ssh-agent. Never put a passphrase in chat or tool arguments.";
		if (platform === "win32") message += " Windows OpenSSH, Git SSH and WSL can use separate agents.";
	}
	return message;
}

export function isRetryableSshFailure(r: RunResult): boolean {
	if (r.code !== 255 || r.timedOut || r.signal) return false;
	const message = `${r.stderr.toString()}\n${r.stdout.toString()}`;
	return /mux_client_request_session|Control socket connect|Connection reset|Connection closed|Broken pipe|Connection timed out|Connection refused|No route to host|kex_exchange_identification/i.test(message);
}

export interface MasterRecycledInfo {
	remote: string;
	socket: string;
	attempt: number;
}

let masterRecycledNotifier: ((info: MasterRecycledInfo) => void) | null = null;

export function setMasterRecycledNotifier(fn: ((info: MasterRecycledInfo) => void) | null): void {
	masterRecycledNotifier = fn;
}

export function notifyMasterRecycled(info: MasterRecycledInfo): void {
	masterRecycledNotifier?.(info);
}

export function isTransportSuccessAfterRetry(r: RunResult): boolean {
	return !r.timedOut && !r.signal && !isRetryableSshFailure(r);
}

export async function runRemoteCommand(t: SshTarget, command: string, opts?: RunOptions): Promise<RunResult> {
	opts = { ...opts, authId: t.socket };
	const shell = remoteShell(t, command, opts?.login !== false);
	const reconnect = opts?.reconnect ?? reconnectCtx.getStore()?.reconnect ?? false;
	const maxAttempts = reconnect ? RECONNECT_MAX_ATTEMPTS : 2; // 2 => historical retry-once
	let r = await runSsh([...sshConnArgs(t), shell], opts);
	let attempt = 1;
	while (isRetryableSshFailure(r) && !opts?.signal?.aborted && attempt < maxAttempts) {
		const next = attempt + 1;
		await closeMaster(t, { reason: "retry" });
		if (reconnect) {
			const delayMs = backoffDelay(next);
			notifyReconnect("retrying", { remote: t.remote, attempt: next, max: maxAttempts, delayMs });
			if (await abortableSleep(delayMs, opts?.signal)) break;
		}
		r = await runSsh([...sshConnArgs(t), shell], opts);
		attempt = next;
	}
	if (reconnect && attempt > 1) {
		notifyReconnect(isRetryableSshFailure(r) ? "gaveup" : "recovered", { remote: t.remote, attempt, max: maxAttempts, delayMs: 0 });
	}
	if (attempt > 1 && isTransportSuccessAfterRetry(r)) {
		notifyMasterRecycled({ remote: t.remote, socket: t.socket, attempt });
	}
	return r;
}

export async function sshExec(t: SshTarget, command: string): Promise<Buffer> {
	const r = await runRemoteCommand(t, command);
	if (r.code !== 0) {
		throw new Error(formatSshFailure(r, undefined, usesPasswordAuth(t.socket)));
	}
	return r.stdout;
}

export async function probePython(t: SshTarget): Promise<boolean> {
	const r = await runRemoteCommand(t, "python3 --version");
	return r.code === 0;
}

export type CloseMasterReason = "retry";

export function createCloseGuard(now: () => number = () => Date.now()) {
	const inFlight = new Map<string, Promise<boolean>>();
	const lastRetryClosedAt = new Map<string, number>();
	return (socket: string, opts: { reason?: CloseMasterReason; debounceMs?: number }, fn: () => Promise<void>): Promise<boolean> => {
		const existing = inFlight.get(socket);
		if (existing) return existing;
		if (opts.reason === "retry") {
			const last = lastRetryClosedAt.get(socket);
			if (last !== undefined && now() - last < (opts.debounceMs ?? 2000)) {
				return Promise.resolve(false);
			}
		}
		const run = (async () => {
			try {
				await fn();
				return true;
			} finally {
				if (opts.reason === "retry") lastRetryClosedAt.set(socket, now());
			}
		})();
		inFlight.set(socket, run);
		void run.finally(() => {
			if (inFlight.get(socket) === run) inFlight.delete(socket);
		});
		return run;
	};
}

const closeGuard = createCloseGuard();

export async function closeMaster(t: Pick<SshTarget, "remote" | "sshOptions" | "socket">, opts: { unlinkSocket?: boolean; reason?: CloseMasterReason } = {}): Promise<void> {
	if (!supportsMultiplexing()) return;
	// Best-effort teardown; ignore errors. Removing the socket after the control
	// command keeps a stale/dead mux socket from being re-used on the next invocation.
	const executed = await closeGuard(t.socket, opts, () =>
		runSsh(["-O", "exit", ...t.sshOptions, ...baseSshOptions(t.socket), "--", t.remote], { timeout: 5, authId: t.socket }).then(() => undefined, () => undefined),
	);
	if (executed && opts.unlinkSocket !== false) await unlink(t.socket).catch(() => {});
}
