import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createSshAuth, disposeSshAuth, isKeyPassphrasePrompt, prepareSshAuth, sealSshAuth, sshAuthArgs } from "./auth";
import { resolveSshExecutable } from "./client";
import { MaskedPassphraseInput, createPassphrasePrompt } from "./passphrase-ui";

function keygen(args: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
	const executable = process.platform === "win32" ? join(dirname(resolveSshExecutable()), "ssh-keygen.exe") : "ssh-keygen";
	return new Promise((resolve, reject) => {
		const child = spawn(executable, args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
		let stderr = "";
		child.stderr.on("data", (data) => { stderr += data; });
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stderr }));
	});
}

test("real encrypted key unlock uses local IPC and reuses memory-only passphrase", { timeout: 20_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-ssh-encrypted-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const key = join(root, "key with spaces & Unicode 密钥");
	const passphrase = 'synthetic test & % ^ " \' 秘密 \\ end';
	assert.equal((await keygen(["-q", "-t", "ed25519", "-N", passphrase, "-f", key])).code, 0);
	const id = `${root}/auth`;
	let prompts = 0;
	await createSshAuth(id, "fixture", { prompt: async () => { prompts++; return passphrase; } });
	t.after(() => disposeSshAuth(id));
	for (let i = 0; i < 2; i++) {
		const auth = prepareSshAuth(id);
		assert.ok(auth.env);
		assert.ok(!JSON.stringify(auth.env).includes(passphrase), "no credential in child environment");
		const directory = dirname(auth.env.SSH_ASKPASS!);
		for (const file of await readdir(directory)) {
			if (file === "socket") continue;
			assert.ok(!(await readFile(join(directory, file), "utf8")).includes(passphrase), "no credential in helper files");
		}
		const result = await keygen(["-y", "-f", key], auth.env);
		auth.finish(result.code === 0);
		assert.equal(result.code, 0, result.stderr);
		assert.ok(!result.stderr.includes(passphrase));
		sealSshAuth(id);
	}
	assert.equal(prompts, 1);
	assert.ok(sshAuthArgs(id).includes("PasswordAuthentication=no"));
	await disposeSshAuth(id);
	assert.deepEqual(sshAuthArgs(id), []);
});

test("cancelled local unlock does not keep reopening the dialog", { timeout: 20_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-ssh-cancel-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const key = join(root, "key");
	assert.equal((await keygen(["-q", "-t", "ed25519", "-N", "synthetic-test-only", "-f", key])).code, 0);
	let prompts = 0;
	await createSshAuth(root, "fixture", { prompt: async () => { prompts++; return undefined; } });
	t.after(() => disposeSshAuth(root));
	for (let i = 0; i < 2; i++) {
		const auth = prepareSshAuth(root);
		const result = await keygen(["-y", "-f", key], auth.env);
		auth.finish(false);
		assert.notEqual(result.code, 0);
	}
	assert.equal(prompts, 1);
});

test("wrong passphrases are bounded across multiple connection probes", { timeout: 20_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-ssh-wrong-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const key = join(root, "key");
	assert.equal((await keygen(["-q", "-t", "ed25519", "-N", "synthetic-test-only", "-f", key])).code, 0);
	let prompts = 0;
	await createSshAuth(root, "fixture", { prompt: async () => { prompts++; return "synthetic-wrong-answer"; } });
	t.after(() => disposeSshAuth(root));
	for (let i = 0; i < 5; i++) {
		const auth = prepareSshAuth(root);
		const result = await keygen(["-y", "-f", key], auth.env);
		auth.finish(false);
		assert.notEqual(result.code, 0);
	}
	assert.equal(prompts, 3);
});

test("aborting unlock cancels the pending local prompt and cleans helper resources", { timeout: 20_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-ssh-abort-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const key = join(root, "key");
	assert.equal((await keygen(["-q", "-t", "ed25519", "-N", "synthetic-test-only", "-f", key])).code, 0);
	const controller = new AbortController();
	let entered!: () => void;
	const prompting = new Promise<void>((resolve) => { entered = resolve; });
	await createSshAuth(root, "fixture", { signal: controller.signal, prompt: async ({ signal }) => {
		entered();
		return new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
	} });
	t.after(() => disposeSshAuth(root));
	const auth = prepareSshAuth(root);
	const helperDirectory = dirname(auth.env!.SSH_ASKPASS!);
	const running = keygen(["-y", "-f", key], auth.env);
	await prompting;
	controller.abort();
	assert.notEqual((await running).code, 0);
	auth.finish(false);
	await disposeSshAuth(root);
	await assert.rejects(readdir(helperDirectory), { code: "ENOENT" });
});

test("only private-key passphrase prompts are accepted", () => {
	assert.ok(isKeyPassphrasePrompt("Enter passphrase for key 'C:\\Keys\\my key': "));
	assert.ok(isKeyPassphrasePrompt("Enter passphrase: "));
	for (const prompt of ["user@host's password:", "Verification code:", "Are you sure you want to continue connecting (yes/no)?", "Password:"]) assert.equal(isKeyPassphrasePrompt(prompt), false);
	assert.equal(createPassphrasePrompt({ mode: "rpc", ui: { custom() { throw new Error("must not prompt"); } } } as any), undefined);
});

test("masked key input never renders plaintext; paste, Unicode, erase and cancel work", () => {
	let answer: string | undefined;
	let completed = false;
	const input = new MaskedPassphraseInput({ remote: "fixture", prompt: "Enter passphrase:", retry: false, signal: new AbortController().signal }, (value) => { answer = value; completed = true; }, () => {}, (_color, value) => value);
	input.handleInput("test秘密");
	input.handleInput("\x1b[200~ &%\x1b[201~");
	assert.ok(!input.render(100).join("\n").includes("test秘密"));
	assert.ok(input.render(8).every((line) => !line.includes("test秘密")));
	input.handleInput("\x7f");
	input.handleInput("\r");
	assert.equal(answer, "test秘密 &");
	assert.ok(completed);
	assert.ok(!input.render(100).join("\n").includes("•"));
	const cancelled = new MaskedPassphraseInput({ remote: "fixture", prompt: "Enter passphrase:", retry: false, signal: new AbortController().signal }, (value) => { answer = value; }, () => {}, (_color, value) => value);
	cancelled.handleInput("discard this");
	cancelled.handleInput("\x1b");
	assert.equal(answer, undefined);
});
