/**
 * Live TUI view for detached taskflow runs.
 *
 * A detached run lives in a separate process with `stdio: "ignore"`, so the
 * tool's `onUpdate` callback dies with the tool call. This module polls the
 * run file that the detached runner keeps current, paints a widget while the
 * run is active, and posts one rendered result message when it terminates —
 * the same observable rhythm as detached subagents.
 */

import { loadRun as coreLoadRun, type RunState } from "taskflow-core";
import { renderProgress, summarizeRun } from "./render.ts";

export const DETACHED_RUN_RESULT_TYPE = "taskflow-run-result";

const widgetKey = (runId: string): string => `taskflow:detached:${runId}`;

/** Plain lines work in both the interactive TUI and `pi --mode rpc`, where a
 * component factory cannot be serialized to the client. */
const plainTheme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

/** Structural surfaces — enough for the real ExtensionAPI/UI and for tests. */
export interface DetachedViewPi {
	sendMessage(message: unknown, options?: unknown): unknown;
	/** A real user message starts/queues an agent turn; unlike sendMessage(). */
	sendUserMessage?(content: string, options?: unknown): unknown;
}
export interface DetachedViewUi {
	setWidget(key: string, content: unknown): void;
	/** Footer status is visible even when the widget area is collapsed. */
	setStatus?(key: string, text: string | undefined): void;
}
export interface DetachedViewOptions {
	pi: DetachedViewPi;
	ui: DetachedViewUi;
	cwd: string;
	runId: string;
	load?: (cwd: string, runId: string) => RunState | null;
	intervalMs?: number;
	setInterval?: (fn: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
	/** Emit the terminal result message; disable for secondary attached watchers. */
	emitResult?: boolean;
	/** Emit a terminal message even when the run file disappeared mid-poll. */
	onMissing?: () => void;
	onTerminal?: (event: { type: "run_terminal"; runId: string; status: "completed" | "failed" | "aborted"; stopReason?: string; error?: string; diagnostics?: string[] }) => void;
}

export interface DetachedRunView {
	poll(): void;
	start(): void;
	stop(): void;
	readonly finished: boolean;
}

/** Compact identity of what the widget renders; skips redundant repaints. */
function renderKey(state: RunState): string {
	return JSON.stringify([
		state.status,
		Object.values(state.phases).map((p) => [p.id, p.status, p.usage?.input ?? 0, p.usage?.output ?? 0]),
		state.finalOutput ?? "",
		state.flowName,
		state.def.phases,
		Object.values(state.phases).map((phase) => [phase.loop?.iterations, phase.repeat?.iterations, phase.promotedPhases]),
	]);
}

function findPhaseDefinition(root: unknown, id: string | undefined): Record<string, unknown> | undefined {
	if (!id || !root || typeof root !== "object") return undefined;
	const seen = new Set<object>();
	const visit = (value: unknown): Record<string, unknown> | undefined => {
		if (!value || typeof value !== "object" || seen.has(value)) return undefined;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) { const found = visit(item); if (found) return found; }
			return undefined;
		}
		const record = value as Record<string, unknown>;
		if (record.id === id) return record;
		for (const item of Object.values(record)) { const found = visit(item); if (found) return found; }
		return undefined;
	};
	return visit(root);
}

const compact = (value: unknown, max = 40): string => {
	if (typeof value !== "string" && typeof value !== "number") return "-";
	const text = String(value).replace(/[\r\n]/g, " ");
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

function phaseDetails(state: RunState): [string, string] | undefined {
	const running = Object.values(state.phases).find((phase) => phase.status === "running");
	if (!running) return [`phase: ${compact(state.flowName)} -> -`, "params: agent=- model=- tools=- timeout=-"];
	const child = running.promotedPhases
		? Object.values(running.promotedPhases).find((phase) => phase.status === "running")
		: Object.values(state.phases).find((phase) => phase.status === "running" && phase.id !== running.id && !state.def.phases.some((definition) => definition.id === phase.id));
	const definitions = state.def.phases as Array<{ id: string; agent?: unknown; model?: unknown; tools?: unknown; timeout?: unknown }>;
	const parentDef = definitions.find((phase) => phase.id === running.id);
	const childDef = definitions.find((phase) => phase.id === child?.id) ?? findPhaseDefinition(state.def, child?.id);
	const childData = child as (typeof child & { agent?: unknown; model?: unknown; tools?: unknown; timeout?: unknown }) | undefined;
	const details = child ? { ...parentDef, ...childDef, ...childData } : parentDef;
	const tools = Array.isArray(details?.tools) ? compact(details.tools.map((tool) => compact(tool, 20)).join(","), 40) : "-";
	const cycle = running.loop?.iterations ?? running.repeat?.iterations;
	const suffix = child || cycle !== undefined ? ` [child:${compact(child?.id ?? running.id)} cycle:${compact(cycle ?? "-")}]` : "";
	return [
		`phase: ${compact(state.flowName)} -> ${compact(child?.id ?? running.id)}${suffix}`,
		`params: agent=${compact(details?.agent)} model=${compact(details?.model)} tools=${compact(tools)} timeout=${compact(details?.timeout)}`,
	];
}

export function createDetachedRunView(opts: DetachedViewOptions): DetachedRunView {
	const load = opts.load ?? coreLoadRun;
	const intervalMs = opts.intervalMs ?? 250;
	const setTimer = opts.setInterval ?? ((fn, ms) => setInterval(fn, ms));
	const clearTimer = opts.clearInterval ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
	let timer: unknown;
	let finished = false;
	let sawState = false;
	let lastKey = "";

	const finish = (state: RunState | null): void => {
		finished = true;
		if (timer !== undefined) clearTimer(timer);
		const summary = state ? summarizeRun(state) : "run file unavailable";
		const failedPhase = state?.status === "failed"
			? Object.values(state.phases).find((phase) => phase.status === "failed")
			: undefined;
		const diagnostics = failedPhase
			? [`Phase: ${failedPhase.id}`, `Error: ${failedPhase.error ?? "phase failed"}`,
				...(failedPhase.output ? ["Output:", ...failedPhase.output.split("\n").slice(0, 3)] : [])].join("\n")
			: "";
		const status = state?.status === "completed" ? "completed" : state?.status === "paused" ? "aborted" : "failed";
		const error = state?.status === "failed" ? Object.values(state.phases).find((phase) => phase.status === "failed")?.error : undefined;
		opts.onTerminal?.({ type: "run_terminal", runId: opts.runId, status, error, diagnostics: diagnostics ? diagnostics.split("\n").slice(0, 4) : [] });
		const text = `Taskflow '${state?.flowName ?? opts.runId}' ${state?.status ?? "unknown"} (${summary}). Run id: ${opts.runId}${diagnostics ? `\n${diagnostics}` : ""}`;
		if (opts.emitResult !== false) {
			opts.pi.sendMessage({
				customType: DETACHED_RUN_RESULT_TYPE,
				content: [{ type: "text", text }],
				details: { state, finalOutput: state?.finalOutput ?? "", runId: opts.runId },
			}, { triggerTurn: false });
			// The custom message is machine-visible but does not force a turn.
			// A real user message wakes the owner agent with actionable details.
			// deliverAs is required when the agent is still streaming.
			const stopReason = status === "completed" ? "end" : status === "aborted" ? "aborted" : failedPhase?.timedOut ? "timeout" : "error";
			opts.pi.sendUserMessage?.(
				`${text}\nstatus=${status} stopReason=${stopReason}${failedPhase ? ` failedPhase=${failedPhase.id}` : ""}`,
				{ deliverAs: "followUp" },
			);
		}
		opts.ui.setWidget(widgetKey(opts.runId), undefined);
		opts.ui.setStatus?.(widgetKey(opts.runId), undefined);
	};

	const poll = (): void => {
		if (finished) return;
		let state: RunState | null;
		try {
			state = load(opts.cwd, opts.runId);
		} catch {
			return; // a transient store read must never kill the view
		}
		if (!state) {
			if (sawState) {
				opts.onMissing?.();
				finish(null);
			}
			return;
		}
		sawState = true;
		const key = renderKey(state);
		if (key !== lastKey) {
			lastKey = key;
			const lines = [...renderProgress(state, plainTheme).split("\n"), ...(state.status === "running" ? phaseDetails(state) ?? [] : [])];
			opts.ui.setWidget(widgetKey(opts.runId), lines);
			opts.ui.setStatus?.(widgetKey(opts.runId), lines[0]);
		}
		if (state.status !== "running") finish(state);
	};

	return {
		poll,
		start(): void {
			poll();
			if (!finished) {
				timer = setTimer(poll, intervalMs);
				(timer as { unref?: () => void } | undefined)?.unref?.();
			}
		},
		stop(): void {
			finished = true;
			if (timer !== undefined) clearTimer(timer);
			opts.ui.setWidget(widgetKey(opts.runId), undefined);
			opts.ui.setStatus?.(widgetKey(opts.runId), undefined);
		},
		get finished(): boolean { return finished; },
	};
}
