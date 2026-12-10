/** Display-only projection of a nested flow's phase states.
 *
 * The snapshot exists solely so a host renderer can draw child rows under a
 * `flow` phase. It is built on the existing progress path from `subState` and
 * deliberately carries no outputs, JSON, prompts or full agent text. Nothing
 * in the scheduler, cache, resume, graft or final-output paths reads it.
 */
import type { Phase } from "../../schema.ts";
import type { FlowChildSnapshot, PhaseState } from "../../store.ts";

const MAX_LIVE_TEXT_CHARS = 80;

function shortLiveText(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const flat = text.replace(/\s+/g, " ").trim();
	if (!flat) return undefined;
	if (flat.length <= MAX_LIVE_TEXT_CHARS) return flat;
	return `${flat.slice(0, MAX_LIVE_TEXT_CHARS - 1)}…`;
}

/**
 * Build child rows in definition order. Phases that have not been created yet
 * appear as `pending` so a renderer can show the full nested plan from the
 * first progress tick. Never reads `output` or `json`.
 */
export function buildFlowChildSnapshot(
	def: { phases: Phase[] },
	states: Record<string, PhaseState>,
): FlowChildSnapshot[] {
	const rows: FlowChildSnapshot[] = [];
	for (const phase of def.phases) {
		const ps = states[phase.id];
		const liveText = shortLiveText(ps?.liveText);
		rows.push({
			id: phase.id,
			status: ps?.status ?? "pending",
			...(ps?.startedAt !== undefined ? { startedAt: ps.startedAt } : {}),
			...(ps?.endedAt !== undefined ? { endedAt: ps.endedAt } : {}),
			...(ps?.attempts !== undefined ? { attempts: ps.attempts } : {}),
			...(liveText !== undefined ? { liveText } : {}),
			...(ps?.model !== undefined ? { model: ps.model } : {}),
			...(ps?.usage !== undefined
				? {
						usage: {
							input: ps.usage.input,
							output: ps.usage.output,
							cacheRead: ps.usage.cacheRead,
							cacheWrite: ps.usage.cacheWrite,
							cost: ps.usage.cost,
						},
					}
				: {}),
		});
	}
	return rows;
}
