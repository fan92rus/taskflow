/**
 * Live TUI view for detached taskflow runs.
 *
 * A detached run lives in a separate process with `stdio: "ignore"`, so the
 * tool's `onUpdate` callback dies with the tool call. This module polls the
 * run file that the detached runner keeps current, paints a widget while the
 * run is active, and posts one rendered result message when it terminates —
 * the same observable rhythm as detached subagents.
 */

import { loadRun as coreLoadRun, type PhaseStateWithIteration, type RunState } from "taskflow-core";
import { FLOW_CHILDREN_ALL, flowChildMeta, renderProgress, summarizeRun } from "./render.ts";

export const DETACHED_RUN_RESULT_TYPE = "taskflow-run-result";

interface WakeReservation { sessionId: string; sentAt?: number }
const wakeKey = Symbol.for("pi.idle-wake.v1");
const wakeGlobal = globalThis as typeof globalThis & { [wakeKey]?: WeakMap<object, WakeReservation> };
const wakeReservations = wakeGlobal[wakeKey] ?? (wakeGlobal[wakeKey] = new WeakMap<object, WakeReservation>());
const WAKE_TTL_MS = 10_000;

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
	setWidget(key: string, content: unknown, options?: { placement?: "aboveEditor" | "belowEditor" }): void;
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
	/** Session wake coordination surfaces from the host. */
	isIdle?: () => boolean;
	sessionManager?: { getSessionId(): string };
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

/** Compact identity of what the widget renders; skips redundant repaints.
 *  Iteration fields are part of the key so an attempt-number bump (or a fresh
 *  iteration snapshot) repaints even when usage and live text are unchanged. */
function renderKey(state: RunState): string {
	return JSON.stringify([
		state.status,
		Object.values(state.phases).map((p) => {
			const it: PhaseStateWithIteration = p;
			return [p.id, p.status, p.usage?.input ?? 0, p.usage?.output ?? 0, p.liveText ?? "", it.attempts ?? 0, it.iterationStartedAt ?? 0, it.iterationUsage?.cost ?? 0,
			p.subProgress ?? null, it.childSnapshot ?? null];
		}),
		state.finalOutput ?? "",
		state.flowName,
		state.def.phases,
		Object.values(state.phases).map((phase) => [phase.loop?.iterations, phase.repeat?.iterations, phase.promotedPhases]),
	]);
}

/** One short footer line: flow identity, the active nested stage (when any),
 *  plus live activity — never a param dump. */
function compactStatus(state: RunState, lines: string[]): string {
	const phases = Object.values(state.phases);
	const running = phases.find((phase) => phase.status === "running" && phase.liveText);
	const live = running?.liveText?.replace(/\s+/g, " ").trim();
	const flowPhase = phases.find((phase) => phase.status === "running" && phase.childSnapshot?.length);
	const runningChild = flowPhase?.childSnapshot?.find((child) => child.status === "running");
	// Only a truncated child window needs the active child's model/cost in the
	// footer — with a full window those fields are already on its row.
	const truncated = (flowPhase?.childSnapshot?.length ?? 0) > FLOW_CHILDREN_ALL;
	const meta = truncated && runningChild ? flowChildMeta(runningChild) : "";
	const stage = flowPhase && runningChild
		? `${flowPhase.id} › ${runningChild.id}${meta ? ` · ${meta}` : ""}`
		: "";
	const prefix = stage ? `${state.flowName} › ${stage}` : state.flowName;
	if (live) return `${prefix} › ${live.length > 88 ? `${live.slice(0, 88)}…` : live}`;
	return stage ? prefix : lines[0] ?? state.flowName;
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
	let uiFailureLogged = false;
	const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error);
	// The ui surface belongs to the tool call that created the view. A session
	// replacement/reload invalidates that ctx while the poll timer is still alive;
	// a stale ui must never escape the timer and kill the host process.
	const paintWidget = (content: string[] | undefined, options?: { placement: "aboveEditor" | "belowEditor" }): void => {
		try {
			if (options) opts.ui.setWidget(widgetKey(opts.runId), content, options);
			else opts.ui.setWidget(widgetKey(opts.runId), content);
		} catch (uiError) {
			if (!uiFailureLogged) {
				uiFailureLogged = true;
				console.error(`[taskflow] detached ui unavailable for ${opts.runId}: ${describeError(uiError)}`);
			}
		}
	};
	const setFooter = (text: string | undefined): void => {
		try {
			opts.ui.setStatus?.(widgetKey(opts.runId), text);
		} catch (uiError) {
			if (!uiFailureLogged) {
				uiFailureLogged = true;
				console.error(`[taskflow] detached ui unavailable for ${opts.runId}: ${describeError(uiError)}`);
			}
		}
	};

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
			// pi itself is also a captured ctx: after a session reload the append can
			// throw assertActive. Log and keep going — the run_terminal event above and
			// the wake path below are the surviving delivery channels.
			try {
				opts.pi.sendMessage({
					customType: DETACHED_RUN_RESULT_TYPE,
					content: [{ type: "text", text }],
					details: { state, finalOutput: state?.finalOutput ?? "", runId: opts.runId },
				}, { triggerTurn: false });
			} catch (resultError) {
				console.error(`[taskflow] terminal result lost for ${opts.runId}: ${describeError(resultError)}`);
			}
			// Wake decision (83r): same pi.idle-wake.v1 reservation contract as pi-agile's
			// leaf-wake. Coordination callbacks are untrusted (a stale ctx throws): contain
			// them — a throw degrades to the no-wake append-only path. The latch is written
			// AFTER a successful send (review R1-b1): a failed wake must not suppress the
			// next legitimate wake within the TTL. The append path stays best-effort (bk5).
			const stopReason = status === "completed" ? "end" : status === "aborted" ? "aborted" : failedPhase?.timedOut ? "timeout" : "error";
			const manager = opts.sessionManager;
			let shouldWake = !opts.isIdle || !manager;
			if (opts.isIdle && manager) {
				try {
					if (opts.isIdle()) {
						const sessionId = manager.getSessionId();
						let reservation = wakeReservations.get(manager);
						if (!reservation || reservation.sessionId !== sessionId) {
							reservation = { sessionId };
							wakeReservations.set(manager, reservation);
						}
						shouldWake = reservation.sentAt === undefined || Date.now() - reservation.sentAt >= WAKE_TTL_MS;
					} else {
						shouldWake = false;
					}
				} catch (coordError) {
					console.error(`[taskflow] wake coordination failed for ${opts.runId}: ${coordError instanceof Error ? coordError.message : String(coordError)}`);
					shouldWake = false;
				}
			}
			try {
				if (shouldWake) {
					opts.pi.sendUserMessage?.(
						`${text}\nstatus=${status} stopReason=${stopReason}${failedPhase ? ` failedPhase=${failedPhase.id}` : ""}`,
						{ deliverAs: "followUp" },
					);
					if (opts.isIdle && manager) {
						const reservation = wakeReservations.get(manager);
						if (reservation) reservation.sentAt = Date.now();
					}
				}
			} catch (wakeError) {
				console.error(`[taskflow] terminal wake lost for ${opts.runId}: ${wakeError instanceof Error ? wakeError.message : String(wakeError)}`);
			}
		}
		paintWidget(undefined);
		setFooter(undefined);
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
				try { opts.onMissing?.(); } catch (missingError) {
					console.error(`[taskflow] missing-run callback failed for ${opts.runId}: ${describeError(missingError)}`);
				}
				try { finish(null); } catch (finishError) {
					console.error(`[taskflow] terminal view failed for ${opts.runId}: ${describeError(finishError)}`);
				}
			}
			return;
		}
		sawState = true;
		const key = renderKey(state);
		if (key !== lastKey) {
			lastKey = key;
			const lines = renderProgress(state, plainTheme).split("\n");
			paintWidget(lines, { placement: "belowEditor" });
			setFooter(compactStatus(state, lines));
		}
		if (state.status !== "running") {
			try { finish(state); } catch (finishError) {
				console.error(`[taskflow] terminal view failed for ${opts.runId}: ${describeError(finishError)}`);
			}
		}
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
			paintWidget(undefined);
			setFooter(undefined);
		},
		get finished(): boolean { return finished; },
	};
}
