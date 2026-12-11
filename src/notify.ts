// ---------------------------------------------------------------------------
// Agent-facing notification sink (re-engages the agent via a follow-up turn)
// ---------------------------------------------------------------------------

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BG_LIFECYCLE_EVENT = "task:subagent:lifecycle";

export type BgLifecycleStatus = "started" | "completed" | "aborted" | "failed";

/** Notify observers (e.g. Exocom) that an async SSH background job/monitor started or ended. */
export function emitBgLifecycle(pi: ExtensionAPI, id: string, status: BgLifecycleStatus): void {
	try {
		(pi as { events?: { emit?: (event: string, payload: unknown) => void } }).events?.emit?.(
			BG_LIFECYCLE_EVENT,
			{ id, status },
		);
	} catch {}
}

/** Push a message that re-engages the agent (completion / log-watch / sync alerts). */
export function sendProcessMessage(pi: ExtensionAPI, content: string, details: Record<string, unknown>): void {
	pi.sendMessage(
		{ customType: "ssh-process", content, display: true, details },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
}
