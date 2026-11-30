import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const CONNECTION_TOOLS = [
	"ssh_disconnect", "ssh_read", "ssh_ls", "ssh_find", "ssh_grep", "ssh_write",
	"ssh_secret_write", "ssh_edit", "ssh_bash", "ssh_process", "ssh_monitor",
	"ssh_push", "ssh_pull", "ssh_sync", "ssh_tunnel",
] as const;

const connectionTools = new Set<string>(CONNECTION_TOOLS);

type ToolInventory = Pick<ExtensionAPI, "getActiveTools"> & {
	getAllTools(): readonly { name: string; exposure?: string }[];
};
type ToolActivationApi = ToolInventory & Pick<ExtensionAPI, "setActiveTools">;

function registeredConnectionTools(pi: ToolInventory): string[] {
	const registered = new Set(pi.getAllTools().filter((tool) => tool.exposure !== "hidden").map((tool) => tool.name));
	return CONNECTION_TOOLS.filter((name) => registered.has(name));
}

export function formatSshToolSelection(pi: ToolInventory): string {
	const active = new Set(pi.getActiveTools());
	const registered = registeredConnectionTools(pi);
	const selected = registered.filter((name) => active.has(name)).length;
	const status = `SSH tools selected in Pi: ${selected}/${registered.length}.`;
	if (!registered.includes("ssh_bash")) {
		return `${status} ssh_bash is not registered; check the extension or tool exclusions. Reconnecting will not register it.`;
	}
	if (!active.has("ssh_bash")) {
		return `${status} ssh_bash is inactive. To restore SSH tools without reconnecting, call ssh_status with restoreTools:true once.`;
	}
	const route = active.has("codemode") ? " If not listed directly, use tools.ssh_bash via codemode." : "";
	return `${status} ssh_bash is selected.${route} If it is still missing from your tool list, tell the user instead of reconnecting or using local tools.`;
}

export function createToolActivation(pi: ToolActivationApi) {
	let hidden = new Set<string>();
	function enable(names: readonly string[]) {
		const active = pi.getActiveTools();
		const updated = [...new Set([...active, ...names])];
		if (updated.length > active.length) pi.setActiveTools(updated);
	}
	function restore() {
		enable(registeredConnectionTools(pi));
		hidden.clear();
	}
	function update(connected: boolean, options: { recoverEmpty?: boolean } = {}): void {
		const active = pi.getActiveTools();
		if (!connected) {
			const kept = active.filter((name) => {
				if (!connectionTools.has(name)) return true;
				hidden.add(name);
				return false;
			});
			if (kept.length < active.length) pi.setActiveTools(kept);
			return;
		}
		const saved = [...hidden];
		// Pi restores the recorded selection before session_start. If that
		// selection was made while disconnected, a new extension instance can
		// have no SSH operations selected and no in-memory list to restore.
		// A successful connect opts into SSH tools only in this empty case.
		const hasOperation = [...active, ...saved].some((name) => name !== "ssh_disconnect" && connectionTools.has(name));
		if (options.recoverEmpty && !hasOperation) restore();
		else {
			enable(saved);
			hidden.clear();
		}
	}
	return { update, restore };
}
