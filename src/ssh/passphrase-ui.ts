import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, decodeKittyPrintable, isKeyRelease, matchesKey, renderFakeCursor, truncateToWidth } from "@earendil-works/pi-tui";
import type { HostKeyPrompt, PassphrasePrompt, PassphraseRequest } from "./auth";

const safeText = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, " ");

// A deliberately small input with no history, undo stack, clipboard integration
// or reveal action. Plaintext is never passed to a text-rendering component.
export class MaskedPassphraseInput {
	focused = false;
	private value = "";
	private paste = false;
	private pasteBuffer = "";
	private finished = false;
	constructor(
		private request: PassphraseRequest,
		private done: (value: string | undefined) => void,
		private renderAgain: () => void,
		private color: (color: "accent" | "dim" | "warning", value: string) => string,
	) {}
	private finish(value?: string): void {
		if (this.finished) return;
		this.finished = true;
		this.value = this.pasteBuffer = "";
		this.done(value);
	}
	dispose(): void { this.value = this.pasteBuffer = ""; this.finished = true; }
	cancel(): void { this.finish(); }
	handleInput(data: string): void {
		if (this.finished || isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { this.finish(); return; }
		if (data.includes("\x1b[200~")) { this.paste = true; data = data.replace("\x1b[200~", ""); }
		if (this.paste) {
			this.pasteBuffer += data;
			const end = this.pasteBuffer.indexOf("\x1b[201~");
			if (end < 0) return;
			const text = this.pasteBuffer.slice(0, end);
			if (!/[\x00-\x1f\x7f-\x9f]/.test(text)) this.value += text;
			this.pasteBuffer = "";
			this.paste = false;
		} else if (matchesKey(data, "enter") || data === "\n") { this.finish(this.value); return; }
		else if (matchesKey(data, "backspace")) this.value = [...this.value].slice(0, -1).join("");
		else if (matchesKey(data, "ctrl+u")) this.value = "";
		else {
			const text = decodeKittyPrintable(data) ?? data;
			if (!/[\x00-\x1f\x7f-\x9f]/.test(text)) this.value += text;
		}
		this.renderAgain();
	}
	invalidate(): void {}
	render(width: number): string[] {
		const password = this.request.mode === "password";
		const bullets = "•".repeat(Math.min([...this.value].length, Math.max(0, width - 4)));
		const cursor = (this.focused ? CURSOR_MARKER : "") + renderFakeCursor(" ");
		return [
			this.color("accent", `${password ? "SSH account password" : "Unlock SSH private key"} — ${safeText(this.request.remote)}`),
			safeText(this.request.prompt),
			...(this.request.retry ? [this.color("warning", `Incorrect ${password ? "password" : "passphrase"}. Try again, or Escape to cancel.`)] : []),
			`> ${bullets}${cursor}`,
			this.color("dim", "Enter submits · Escape cancels · Ctrl+U clears"),
			this.color("dim", password ? "Sent to the verified SSH server, never saved or sent to the model." : "Kept in memory until disconnect; never saved or sent to the model."),
		].map((line) => truncateToWidth(line, width));
	}
}

export function createPassphrasePrompt(ctx?: ExtensionContext): PassphrasePrompt | undefined {
	if (ctx?.mode !== "tui" || typeof ctx.ui?.custom !== "function") return undefined;
	return async (request) => {
		if (request.signal.aborted) return undefined;
		return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
			let input: MaskedPassphraseInput;
			const cancel = () => input.cancel();
			input = new MaskedPassphraseInput(request, (value) => {
				request.signal.removeEventListener("abort", cancel);
				done(value);
			}, () => tui.requestRender(), (color, text) => theme.fg(color, text));
			request.signal.addEventListener("abort", cancel, { once: true });
			if (request.signal.aborted) queueMicrotask(cancel);
			return input;
		}, { blocked: { kind: "auth", message: `${request.mode === "password" ? "Enter SSH password" : "Unlock SSH key"} for ${safeText(request.remote)}` } });
	};
}

export function createHostKeyPrompt(ctx?: ExtensionContext): HostKeyPrompt | undefined {
	if (ctx?.mode !== "tui" || typeof ctx.ui?.custom !== "function") return undefined;
	return async (request) => {
		if (request.signal.aborted) return false;
		return ctx.ui.custom<boolean>((_tui, theme, _kb, done) => {
			let finished = false;
			const cancel = () => finish(false);
			const finish = (trusted: boolean) => {
				if (finished) return;
				finished = true;
				request.signal.removeEventListener("abort", cancel);
				done(trusted && !request.signal.aborted);
			};
			request.signal.addEventListener("abort", cancel, { once: true });
			if (request.signal.aborted) queueMicrotask(cancel);
			return {
				handleInput(data) {
					if (isKeyRelease(data)) return;
					if (matchesKey(data, "y")) finish(true);
					else if (matchesKey(data, "n") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) cancel();
				},
				render(width) {
					const columns = Math.max(1, width);
					const fingerprint = request.fingerprint.match(new RegExp(`.{1,${columns}}`, "g")) ?? [];
					return [
						theme.fg("warning", `Verify new SSH host — ${safeText(request.remote)}`),
						`${request.algorithm} host key fingerprint:`,
						...fingerprint,
						"Compare with the fingerprint from a trusted source.",
						"Match: press y · Cancel: n or Esc",
					].map((line) => truncateToWidth(line, width));
				},
				invalidate() {},
				dispose() { request.signal.removeEventListener("abort", cancel); },
			};
		}, { blocked: { kind: "auth", message: `Verify the SSH host key for ${safeText(request.remote)}` } });
	};
}
