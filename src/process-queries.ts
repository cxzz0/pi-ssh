// ---------------------------------------------------------------------------
// Remote process registry queries (used by ssh_process AND the /ssh dashboard)
// ---------------------------------------------------------------------------
// All functions take an explicit SshTarget; nothing here depends on the active
// connection, so both the tool and the dashboard share one source of truth.

import type { SshTarget } from "./types";
import { buildEnvExports, shQuote, toRemotePath } from "./utils";
import { runRemoteCommand, sshFailureMessage } from "./ssh/transport";
import { processRoot, READ_PROCESS_STATUS } from "./process-status";

export { buildKillCommand } from "./process-kill";

export { processRoot };

export interface ProcRow {
	id: string;
	name: string;
	status: "running" | "exited";
	code: number | null;
	pid: string;
	/** Epoch ms decoded from the id prefix (base36 Date.now() at start), or null. */
	startedMs: number | null;
}

// Single source of truth for the process listing. The structured parse below and
// the ssh_process `list` text output both derive from this one command.
export function buildProcessListCommand(root: string): string {
	return `root=${shQuote(root)}; if [ ! -d "$root" ]; then echo 'No remote processes.'; exit 0; fi; found=0; for d in "$root"/*; do [ -d "$d" ] || continue; found=1; id=$(basename "$d"); name=$(cat "$d/name" 2>/dev/null || true); ${READ_PROCESS_STATUS}; if [[ "$status" == running ]]; then code='-'; else status=exited; code=\${code:-?}; fi; printf '%s\t%s\texit=%s\tpid=%s\t%s\n' "$id" "$status" "$code" "$pid" "$name"; done; [ "$found" -eq 0 ] && echo 'No remote processes.' || true`;
}

export function parseProcRows(text: string): ProcRow[] {
	const rows: ProcRow[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim() || line.trim() === "No remote processes.") continue;
		const parts = line.split("\t");
		if (parts.length < 5) continue;
		const [id, statusRaw, exitField, pidField] = parts;
		const name = parts.slice(4).join("\t");
		if (statusRaw !== "running" && statusRaw !== "exited") continue;
		const status = statusRaw;
		const codeStr = exitField.startsWith("exit=") ? exitField.slice(5) : "";
		const code = status === "exited" && /^\d+$/.test(codeStr) ? Number(codeStr) : null;
		const pid = pidField.startsWith("pid=") ? pidField.slice(4) : pidField;
		const base = id.split("-")[0];
		const ms = Number.parseInt(base, 36);
		rows.push({ id, name, status, code: Number.isNaN(code as number) ? null : code, pid, startedMs: Number.isNaN(ms) ? null : ms });
	}
	return rows;
}

// Reproduce the exact ssh_process `list` text from structured rows, byte-identical
// to the legacy inline command output (so the agent-facing tool is unchanged).
export function formatProcRows(rows: ProcRow[]): string {
	return rows
		.map((r) => {
			const code = r.status === "running" ? "-" : r.code === null ? "?" : String(r.code);
			return `${r.id}\t${r.status}\texit=${code}\tpid=${r.pid}\t${r.name}`;
		})
		.join("\n");
}

export async function listProcesses(t: SshTarget, signal?: AbortSignal): Promise<ProcRow[]> {
	const r = await runRemoteCommand(t, buildProcessListCommand(processRoot(t)), { signal, login: false });
	if (r.code !== 0) throw new Error(`${sshFailureMessage(r)}: ${r.stderr.toString().trim() || r.stdout.toString().trim()}`);
	return parseProcRows(r.stdout.toString());
}

export interface ProcessRefResolution {
	id: string;
	row?: ProcRow;
	matchedBy: "id" | "name";
}

export function resolveProcessRef(
	rows: ProcRow[],
	ref: { id?: string; name?: string },
	opts?: { preferRunning?: boolean },
): ProcessRefResolution {
	const id = ref.id?.trim();
	if (id) {
		if (!/^[\w-]+$/.test(id)) throw new Error("Invalid remote process id");
		return { id, matchedBy: "id" };
	}
	const name = ref.name?.trim();
	if (!name) throw new Error("ssh_process requires id or name for this action");
	const matches = rows.filter((r) => r.name === name);
	if (!matches.length) throw new Error(`No remote process named "${name}". Use ssh_process list to see available jobs.`);
	matches.sort((a, b) => {
		if (opts?.preferRunning && a.status !== b.status) return a.status === "running" ? -1 : 1;
		const byStart = (b.startedMs ?? 0) - (a.startedMs ?? 0);
		return byStart || b.id.localeCompare(a.id);
	});
	return { id: matches[0].id, row: matches[0], matchedBy: "name" };
}

export function buildClearCommand(root: string): string {
	return `root=${shQuote(root)}; if [ ! -d "$root" ]; then echo 'No remote processes.'; exit 0; fi; removed=0; kept=0; for d in "$root"/*; do [ -d "$d" ] || continue; ${READ_PROCESS_STATUS}; if [[ "$status" == running || -d "$d/cancelling" ]]; then kept=$((kept+1)); continue; fi; rm -rf "$d" && removed=$((removed+1)); done; rmdir "$root" 2>/dev/null || true; printf 'Cleared %s finished process(es); %s still running.\n' "$removed" "$kept"`;
}

export function processRunScript(
	t: SshTarget,
	params: {
		command: string;
		cwd?: string;
		env?: Record<string, string>;
		commandPrefix?: string;
	},
	localCwd: string,
): string {
	const cwd = params.cwd?.trim() ? toRemotePath(params.cwd, localCwd, t.remoteCwd, t.remoteHome) : t.remoteCwd;
	const lines = [
		"#!/usr/bin/env bash",
		`cd -- ${shQuote(cwd)} || exit $?`,
	];
	lines.push(...buildEnvExports({ ...t.defaultEnv, ...params.env }));
	if (t.defaultCommandPrefix?.trim()) lines.push(t.defaultCommandPrefix);
	if (params.commandPrefix?.trim()) lines.push(params.commandPrefix);
	lines.push(params.command);
	return `${lines.join("\n")}\n`;
}
