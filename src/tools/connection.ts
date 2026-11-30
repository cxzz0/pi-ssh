// ---------------------------------------------------------------------------
// Agent-callable connection management: ssh_connect / ssh_disconnect / ssh_status
// ---------------------------------------------------------------------------

import { Type } from "typebox";
import type { SshContext } from "../context";
import { formatSshSitrep } from "../sitrep";
import { checkPiControlMaster } from "../doctor";
import { supportsMultiplexing } from "../ssh/transport";
import { formatSshToolSelection } from "../tool-activation";

export function setupConnectionTools(ssh: SshContext): void {
	const { pi, getTarget, switchTarget, disconnect, refreshStatus, connectedText, profileNames, restoreSshTools, render } = ssh;
	const { str, sshTitle } = render;
	const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

	pi.registerTool({
		name: "ssh_connect",
		label: "ssh_connect",
		description: "Connect, reconnect, or switch the active SSH remote for ssh_* tools. Same target syntax as /ssh; supports heartbeat tuning and fresh reconnects. Encrypted keys unlock through a local masked TUI prompt; never pass a key passphrase in arguments or chat.",
		promptSnippet: "Connect or switch the active SSH remote used by ssh_* tools",
		promptGuidelines: ["Use ssh_connect when disconnected or switching remotes. If already connected but ssh_bash is missing, call ssh_status with restoreTools:true once. If it is still missing, tell the user; do not keep reconnecting or switch to local tools. Use fresh:true to refresh remote login state, not tool selection."],
		parameters: Type.Object({
			target: Type.String({ description: "SSH target: user@host[:/abs/path], ssh options, @profile, plus optional --activate/--env/--shell/--fresh" }),
			fresh: Type.Optional(Type.Boolean({ description: "Close the current pi-owned ControlMaster and remove its socket before connecting, forcing a new remote login session." })),
			heartbeatEnabled: Type.Optional(Type.Boolean({ description: "Enable the observational footer heartbeat (default true)." })),
			heartbeatIntervalSeconds: Type.Optional(Type.Number({ minimum: 0.5, description: "Seconds between heartbeat probes (default 10)." })),
			heartbeatTimeoutSeconds: Type.Optional(Type.Number({ minimum: 1, description: "Per-probe SSH timeout in seconds (default 30)." })),
		}),
		renderCall(args: any, theme: any, context: any) {
			return sshTitle("connect", theme.fg("accent", str(args?.target)), theme, context);
		},
		async execute(_id, params: { target: string; fresh?: boolean; heartbeatEnabled?: boolean; heartbeatIntervalSeconds?: number; heartbeatTimeoutSeconds?: number }, _signal, _onUpdate, ctx) {
			refreshStatus(ctx);
			const next = await switchTarget(params.target, {
				signal: _signal,
				fresh: params.fresh,
				heartbeatEnabled: params.heartbeatEnabled,
				heartbeatIntervalSeconds: params.heartbeatIntervalSeconds,
				heartbeatTimeoutSeconds: params.heartbeatTimeoutSeconds,
			});
			refreshStatus(ctx);
			return result(`${connectedText(next)}\n${formatSshToolSelection(pi)}`);
		},
	});

	pi.registerTool({
		name: "ssh_disconnect",
		label: "ssh_disconnect",
		description: "Disconnect the active SSH remote. Local tools are unaffected.",
		promptSnippet: "Disconnect the active SSH remote",
		parameters: Type.Object({}),
		renderCall(_args: any, theme: any, context: any) {
			return sshTitle("disconnect", "", theme, context);
		},
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			await disconnect();
			refreshStatus(ctx);
			return { content: [{ type: "text" as const, text: "SSH disconnected. Local tools remain local." }], details: undefined };
		},
	});

	pi.registerTool({
		name: "ssh_status",
		label: "ssh_status",
		description: "Show the SSH remote and which SSH tools Pi has selected. If tools are missing while connected, pass restoreTools:true once to reselect them without reconnecting. Pass verbose:true for processes, monitors, tunnels, and sync state.",
		promptSnippet: "Show SSH connection/tool selection or restore SSH tools without reconnecting",
		parameters: Type.Object({
			verbose: Type.Optional(Type.Boolean({ description: "Include processes, monitors, tunnels, and sync state (default false)" })),
			restoreTools: Type.Optional(Type.Boolean({ description: "Reselect registered SSH tools for this connection and report selection only, without remote I/O (default false)" })),
		}),
		renderCall(args: any, theme: any, context: any) {
			return sshTitle("status", args?.restoreTools ? "restore tools" : "", theme, context);
		},
		async execute(_id, params: { verbose?: boolean; restoreTools?: boolean }) {
			const t = getTarget();
			if (!t) return result(params.restoreTools ? "SSH: not connected. Use ssh_connect first." : "SSH: not connected");
			if (params.restoreTools) {
				restoreSshTools();
				return result(`${connectedText(t)}\n${formatSshToolSelection(pi)}`);
			}
			const selection = formatSshToolSelection(pi);
			if (params.verbose) return result(`${await formatSshSitrep(ssh, t)}\n\n${selection}`);
			const base = connectedText(t);
			const masterLine = supportsMultiplexing() ? `\npi ControlMaster: ${await checkPiControlMaster(t)} (${t.socket})` : "\nTransport: Windows OpenSSH (independent sessions; no ControlMaster)";
			let profiles: string[] = [];
			try { profiles = profileNames(); } catch { /* corrupt profiles file: ignore for status */ }
			const profileLine = profiles.length ? `\nSaved profiles (reconnect with ssh_connect '@name'): ${profiles.map((n) => `@${n}`).join(", ")}` : "";
			return result(`${base}${masterLine}\n${selection}${profileLine}`);
		},
	});
}
