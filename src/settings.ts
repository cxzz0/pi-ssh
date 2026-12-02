import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function createSshSettings(path = join(homedir(), ".pi", "ssh-settings.json")) {
	function read(): Record<string, unknown> {
		let contents: string;
		try { contents = readFileSync(path, "utf8"); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw error;
		}
		let value: unknown;
		try { value = JSON.parse(contents); } catch { /* report the path, not file contents */ }
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid SSH settings in ${path}.`);
		return value as Record<string, unknown>;
	}

	return {
		passwordLoginEnabled: () => read().passwordLogin === true,
		setPasswordLogin(enabled: boolean) {
			const settings = { ...read(), passwordLogin: enabled };
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const pending = `${path}.${randomUUID()}.tmp`;
			try {
				writeFileSync(pending, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600 });
				renameSync(pending, path);
			} finally {
				rmSync(pending, { force: true });
			}
		},
	};
}
