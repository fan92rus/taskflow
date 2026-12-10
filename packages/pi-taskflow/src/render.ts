/**
 * TUI rendering for the taskflow tool and commands.
 *
 * Design goals: high information density, column alignment, and width-safe
 * single-cell status glyphs (no double-width emoji that break alignment).
 */

import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { formatTokens, type UsageStats } from "taskflow-core";
import type { FlowChildSnapshot, PhaseState, PhaseStateWithIteration, RunState } from "taskflow-core";
import { dependenciesOf, LOOP_DEFAULT_MAX_ITERATIONS, LOOP_HARD_MAX_ITERATIONS, type Phase, topoLayers } from "taskflow-core";

// Single-width glyphs (Geometric Shapes / check marks) — keep columns aligned.
const ICON: Record<PhaseState["status"], { ch: string; color: string }> = {
	done: { ch: "✓", color: "success" },
	running: { ch: "◐", color: "warning" },
	failed: { ch: "✗", color: "error" },
	skipped: { ch: "⊘", color: "muted" },
	pending: { ch: "○", color: "dim" },
};

function icon(status: PhaseState["status"], theme: Theme): string {
	if (status === "running") return theme.fg("warning", spinnerFrame());
	const i = ICON[status] ?? ICON.pending;
	return theme.fg(i.color as any, i.ch);
}

export function shortModel(model?: string): string {
	if (!model) return "";
	return model.split("/").pop() ?? model;
}

// Braille dots spinner (ora classic) — smooth, clockwise, single-width.
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
function spinnerFrame(): string {
	return SPINNER[Math.floor(Date.now() / 120) % SPINNER.length];
}

// Elapsed as 5s / 3m30s / 1h05m
function elapsed(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	if (s < 3600) {
		const m = Math.floor(s / 60);
		const ss = s % 60;
		return `${m}m${ss.toString().padStart(2, "0")}s`;
	}
	const h = Math.floor(s / 3600);
	const mm = Math.floor((s % 3600) / 60);
	return `${h}h${mm.toString().padStart(2, "0")}m`;
}

function phaseElapsed(ps: PhaseState): number {
	if (!ps.startedAt) return 0;
	// Guard against a stale/clock-skewed endedAt that precedes startedAt (e.g. a
	// resumed phase that still carries a previous attempt's endedAt): treat such
	// an end time as absent and fall back to now. Finally clamp to >= 0 so the
	// TUI never shows a negative (and frozen) elapsed time.
	const end = ps.endedAt && ps.endedAt >= ps.startedAt ? ps.endedAt : Date.now();
	return Math.max(0, end - ps.startedAt);
}

function miniBar(done: number, total: number, theme: Theme, width = 8): string {
	if (total <= 0) return "";
	const filled = Math.max(0, Math.min(width, Math.round((done / total) * width)));
	return theme.fg("accent", "━".repeat(filled)) + theme.fg("dim", "─".repeat(width - filled));
}

function agentRole(phase: Phase, ps: PhaseState | undefined, theme: Theme): string {
	const role = phase.agent ?? phase.type ?? "agent";
	const model = ps?.model ? shortModel(ps.model) : "";
	if (!model) return theme.fg("accent", role);
	return theme.fg("accent", role) + theme.fg("dim", `（${model}）`);
}

export function formatCost(cost: number): string {
	return cost >= 0.01 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(4)}`;
}

function costStr(usage: UsageStats | undefined, theme: Theme): string {
	// Measured zero cost is displayed like any other cost; only missing usage hides it.
	if (!usage) return "";
	return theme.fg("muted", formatCost(usage.cost));
}

/** Display meta for a child row/footer: short model id + accumulated cost. */
export function flowChildMeta(child: Pick<FlowChildSnapshot, "model" | "usage">): string {
	const parts: string[] = [];
	const model = shortModel(child.model);
	if (model) parts.push(model);
	if (child.usage) parts.push(formatCost(child.usage.cost));
	return parts.join(" · ");
}

function flatTail(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One-line summary for a terminal `flow` phase. All numbers come from the
 *  parent state; child usage is never summed here (that would double count). */
function flowSummaryDetail(state: RunState, ps: PhaseState): string {
	const snapshot = ps.childSnapshot ?? [];
	const done = ps.subProgress?.done ?? snapshot.filter((c) => c.status === "done").length;
	const total = ps.subProgress?.total ?? snapshot.length;
	const time = ps.startedAt ? elapsed(phaseElapsed(ps)) : "—";
	const model = shortModel(snapshot.find((c) => c.model)?.model) || "—";
	const usage = ps.usage;
	const cost = usage ? formatCost(usage.cost) : "—";
	const tokens = usage
		? `${formatTokens(usage.input + usage.output + usage.cacheRead + usage.cacheWrite)} tok`
		: "—";
	return `✓ ${done}/${total} · ${time} · ${model} · ${cost} · ${tokens} · ${state.runId || "—"}`;
}

/** Tail for a failed/blocked flow: parent error, then the first failed child's
 *  display-capped error, then the `blocked` marker. Full errors stay in state. */
function flowErrorTail(state: RunState, ps: PhaseState): string {
	if (ps.status !== "failed") return "";
	if (ps.error) return flatTail(ps.error);
	const failedChild = ps.childSnapshot?.find((c) => c.status === "failed" && c.error);
	if (failedChild?.error) return flatTail(failedChild.error);
	return state.status === "blocked" ? "blocked" : "";
}

function aggregateCost(state: RunState): number {
	let c = 0;
	for (const p of Object.values(state.phases)) c += p.usage?.cost ?? 0;
	return c;
}

function runElapsed(state: RunState): number {
	const starts = Object.values(state.phases)
		.map((p) => p.startedAt)
		.filter((x): x is number => !!x);
	if (starts.length === 0) return 0;
	const min = Math.min(...starts);
	const ends = Object.values(state.phases).map((p) => p.endedAt ?? Date.now());
	const max = ends.length ? Math.max(...ends) : Date.now();
	return Math.max(0, max - min);
}

/** Total attempts an iterative phase definition allows: loops cap at maxIterations
 *  (same clamp as the runtime); retrying gates at retry.max + 1 (the initial attempt
 *  plus retries). Non-iterative phases return undefined. */
function iterativeAttemptCap(phase: Phase): number | undefined {
	const type = phase.type ?? "agent";
	if (type === "loop") {
		const raw = phase.maxIterations ?? LOOP_DEFAULT_MAX_ITERATIONS;
		return Math.max(1, Math.min(LOOP_HARD_MAX_ITERATIONS, Math.floor(raw)));
	}
	if (type === "gate" && phase.onBlock === "retry") return (phase.retry?.max ?? 1) + 1;
	return undefined;
}

/** The running iterative phase the header metrics describe: the first in DAG
 *  order; the iteration number is max(attempts) across all active iterative
 *  phases (a gate and its upstream share the retry-loop number). Null on the
 *  first iteration — the header stays current until a second attempt starts. */
function selectIterationMetrics(state: RunState, orderedPhases: Phase[]): {
	phase: Phase;
	ps: PhaseStateWithIteration;
	n: number;
	m: number;
	shared: boolean;
} | null {
	const active: Array<{ phase: Phase; ps: PhaseStateWithIteration; cap: number }> = [];
	for (const phase of orderedPhases) {
		const ps = state.phases[phase.id];
		if (!ps || ps.status !== "running") continue;
		const cap = iterativeAttemptCap(phase);
		if (cap === undefined) continue;
		active.push({ phase, ps, cap });
	}
	if (active.length === 0) return null;
	const selected = active[0];
	const n = Math.max(...active.map((a) => a.ps.attempts ?? 1));
	if (n < 2 || selected.cap < 2) return null;
	return { phase: selected.phase, ps: selected.ps, n, m: selected.cap, shared: active.length > 1 };
}

export function summarizeRun(state: RunState): string {
	const phases = Object.values(state.phases);
	const done = phases.filter((p) => p.status === "done").length;
	const failed = phases.filter((p) => p.status === "failed").length;
	const running = phases.filter((p) => p.status === "running").length;
	const total = Object.keys(state.phases).length;
	const bits = [`${done}/${total} done`];
	if (running) bits.push(`${running} running`);
	if (failed) bits.push(`${failed} failed`);
	return bits.join(", ");
}

/** Build the detail column for a phase (the right-hand info). */
function phaseDetail(phase: Phase, ps: PhaseState | undefined, theme: Theme): string {
	const detail = phaseDetailInner(phase, ps, theme);
	// Side-effect marker: the phase declared idempotent:false — it is never
	// cached and transient errors are not auto-retried.
	if (ps?.sideEffect) return detail + theme.fg("warning", "  ⚡");
	return detail;
}

function phaseDetailInner(phase: Phase, ps: PhaseState | undefined, theme: Theme): string {
	const type = phase.type ?? "agent";
	if (!ps || ps.status === "pending") return theme.fg("dim", "—");

	if (ps.status === "skipped") {
		const reason = (ps.error ?? "upstream failed").replace(/\s+/g, " ");
		const snip = reason.length > 52 ? `${reason.slice(0, 52)}…` : reason;
		return theme.fg("muted", `skipped · ${snip}`) + (ps.warnings?.length ? theme.fg("warning", `  ⚠${ps.warnings.length}`) : "");
	}

	const isFanout = type === "map" || type === "parallel" || type === "flow";

	if (ps.status === "failed") {
		const e = (ps.error ?? "failed").replace(/\s+/g, " ");
		const snip = e.length > 56 ? `${e.slice(0, 56)}…` : e;
		const tag = ps.timedOut ? theme.fg("warning", "⏱ ") : "";
		if (isFanout && ps.subProgress) {
			const { done, total, failed } = ps.subProgress;
			return (
				theme.fg("toolOutput", `${done - failed}/${total}`) +
				theme.fg("error", ` ${failed}✗`) +
				(snip ? tag + theme.fg("error", `  ${snip}`) : tag) +
				(ps.warnings?.length ? theme.fg("warning", `  ⚠${ps.warnings.length}`) : "")
			);
		}
		return tag + theme.fg("error", snip) + (ps.warnings?.length ? theme.fg("warning", `  ⚠${ps.warnings.length}`) : "");
	}

	const t = phaseElapsed(ps);
	const time = t ? theme.fg("dim", elapsed(t)) : "";

	if (ps.status === "running") {
		const roleLabel = agentRole(phase, ps, theme);
		const cost = costStr(ps.usage, theme);
		if (isFanout && ps.subProgress) {
			const { done, total, running, failed } = ps.subProgress;
			let s = `${miniBar(done, total, theme)} ${theme.fg("toolOutput", `${done}/${total}`)}`;
			if (running) s += theme.fg("dim", ` · ${running} run`);
			if (failed) s += theme.fg("error", ` · ${failed}✗`);
			s += `  ${roleLabel}`;
			if (cost) s += `  ${cost}`;
			if (time) s += `  ${time}`;
			if (ps.warnings?.length) s += theme.fg("warning", `  ⚠${ps.warnings.length}`);
			return s;
		}
		let s = roleLabel;
		if (cost) s += `  ${cost}`;
		// Active iterative phase (issue fb75): live iteration number, same
		// second-iteration rule as the header metrics.
		if (iterativeAttemptCap(phase) !== undefined && ps.attempts && ps.attempts >= 2) {
			s += theme.fg("warning", `  ↻${ps.attempts}`);
		}
		if (time) s += `  ${time}`;
		if (ps.warnings?.length) s += theme.fg("warning", `  ⚠${ps.warnings.length}`);
		return s;
	}

	// done
	// Cross-run cache hit: show a compact badge with age and the $0 cost.
	if (ps.cacheHit === "cross-run") {
		const ageMs = ps.endedAt ? Date.now() - ps.endedAt : 0;
		let c = theme.fg("success", "✓") + " " + theme.fg("toolOutput", theme.bold("CACHED")) + theme.fg("dim", " cross-run");
		if (ageMs > 1500) c += theme.fg("dim", ` · ${elapsed(ageMs)} ago`);
		if (ps.warnings?.length) c += theme.fg("warning", `  ⚠${ps.warnings.length}`);
		return c;
	}
	if (isFanout) {
		const { done = 0, total = 0, failed = 0 } = ps.subProgress ?? {};
		let s = theme.fg("success", `${total}✓`);
		if (failed) s = theme.fg("toolOutput", `${done - failed}/${total}`) + theme.fg("error", ` ${failed}✗`);
		const cost = costStr(ps.usage, theme);
		if (cost) s += `  ${cost}`;
		if (time) s += `  ${time}`;
		if (ps.warnings?.length) s += theme.fg("warning", `  ⚠${ps.warnings.length}`);
		return s;
	}
	// single-agent done
	const roleLabel = agentRole(phase, ps, theme);
	const cost = costStr(ps.usage, theme);
	if (ps.approval) {
		const d = ps.approval.decision;
		const color = d === "reject" ? "error" : d === "edit" ? "warning" : "success";
		let a = theme.fg("warning", "⚠") + " " + theme.fg(color as Parameters<typeof theme.fg>[0], theme.bold(d.toUpperCase()));
		if (ps.approval.auto) a += theme.fg("dim", " auto");
		if (cost) a += `  ${cost}`;
		if (time) a += `  ${time}`;
		if (ps.warnings?.length) a += theme.fg("warning", `  ⚠${ps.warnings.length}`);
		return a;
	}
	if (ps.gate) {
		const badge =
			ps.gate.verdict === "block" ? theme.fg("error", theme.bold("BLOCK")) : theme.fg("success", "PASS");
		let g = badge;
		// Scoring gate: show the combined deterministic/judge score next to the verdict.
		if (ps.gate.scores) g += theme.fg("toolOutput", ` ${ps.gate.scores.combined.toFixed(2)}`);
		if (ps.gate.reason) {
			const r = ps.gate.reason.replace(/\s+/g, " ");
			g += theme.fg("dim", ` ${r.length > 44 ? `${r.slice(0, 44)}…` : r}`);
		}
		const cost = costStr(ps.usage, theme);
		if (cost) g += `  ${cost}`;
		if (time) g += `  ${time}`;
		if (ps.warnings?.length) g += theme.fg("warning", `  ⚠${ps.warnings.length}`);
		return g;
	}
	if (ps.loop) {
		const stopLabel =
			ps.loop.stop === "until"
				? theme.fg("success", "done")
				: ps.loop.stop === "converged"
					? theme.fg("toolOutput", "converged")
					: ps.loop.stop === "maxIterations"
						? theme.fg("warning", "max")
						: theme.fg("error", "failed");
		let l = theme.fg("toolTitle", `↻${ps.loop.iterations}`) + " " + stopLabel;
		const cost = costStr(ps.usage, theme);
		if (cost) l += `  ${cost}`;
		if (time) l += `  ${time}`;
		if (ps.warnings?.length) l += theme.fg("warning", `  ⚠${ps.warnings.length}`);
		return l;
	}
	if (ps.tournament) {
		const { variants, winner, mode } = ps.tournament;
		let w =
			theme.fg("toolTitle", `⚑ ${variants}→`) +
			theme.fg("success", mode === "aggregate" ? "aggregate" : `#${winner}`);
		if (ps.tournament.reason) {
			const r = ps.tournament.reason.replace(/\s+/g, " ");
			w += theme.fg("dim", ` ${r.length > 36 ? `${r.slice(0, 36)}…` : r}`);
		}
		const cost = costStr(ps.usage, theme);
		if (cost) w += `  ${cost}`;
		if (time) w += `  ${time}`;
		if (ps.warnings?.length) w += theme.fg("warning", `  ⚠${ps.warnings.length}`);
		return w;
	}
	let s = roleLabel;
	if (cost) s += `  ${cost}`;
	if (ps.attempts && ps.attempts > 1) s += theme.fg("warning", `  ↻${ps.attempts - 1}`);
	if (time) s += `  ${time}`;
	if (ps.warnings?.length) s += theme.fg("warning", `  ⚠${ps.warnings.length}`);
	return s;
}

/** Header line: status glyph + name + compact totals. `orderedPhases` is the
 *  DAG-ordered phase list used to pick the iteration-metrics subject. */
function headerLine(state: RunState, theme: Theme, orderedPhases: Phase[]): string {
	const phases = Object.values(state.phases);
	const done = phases.filter((p) => p.status === "done").length;
	const failed = phases.filter((p) => p.status === "failed").length;
	const running = phases.filter((p) => p.status === "running").length;
	const total = Object.keys(state.phases).length;

	const head =
		state.status === "completed"
			? theme.fg("success", "✓")
			: state.status === "failed"
				? theme.fg("error", "✗")
				: state.status === "blocked"
					? theme.fg("error", "⊗")
					: state.status === "paused"
						? theme.fg("warning", "‖")
						: theme.fg("warning", spinnerFrame());

	let line =
		`${head} ${theme.fg("toolTitle", theme.bold("taskflow"))} ` +
		theme.fg("accent", state.flowName) +
		theme.fg("muted", `  ${done}/${total}`);
	if (running) line += theme.fg("warning", ` · ${running}▸`);
	if (failed) line += theme.fg("error", ` · ${failed}✗`);
	if (state.status === "blocked") line += theme.fg("error", " · blocked");
	const sel = selectIterationMetrics(state, orderedPhases);
	if (sel) {
		// Second iteration onward: the tail carries the iteration metrics in ONE
		// line (issue fb75) — iter N/M, current-attempt cost/time, run totals and
		// the declared budget — replacing the plain cost/elapsed tail.
		const usd = (c: number): string => (c >= 0.01 ? `$${c.toFixed(2)}` : `$${c.toFixed(4)}`);
		const cur = sel.ps.iterationStartedAt
			? ` · cur ${usd(sel.ps.iterationUsage?.cost ?? 0)}/${elapsed(Date.now() - sel.ps.iterationStartedAt)}`
			: "";
		const total = ` · total ${usd(aggregateCost(state))}/${elapsed(runElapsed(state))}`;
		const budgetPart = state.def.budget?.maxUSD !== undefined ? ` · budget $${state.def.budget.maxUSD}` : "";
		line += theme.fg("muted", ` · ${sel.shared ? `${sel.phase.id} ` : ""}iter ${sel.n}/${sel.m}${cur}${total}${budgetPart}`);
		return line;
	}
	const cost = aggregateCost(state);
	const budget = state.def.budget;
	if (budget?.maxUSD !== undefined) line += theme.fg("muted", ` · $${cost >= 0.01 ? cost.toFixed(2) : cost.toFixed(4)}/$${budget.maxUSD}`);
	else if (cost) line += theme.fg("muted", ` · $${cost >= 0.01 ? cost.toFixed(2) : cost.toFixed(4)}`);
	const el = runElapsed(state);
	if (el) line += theme.fg("dim", ` · ${elapsed(el)}`);
	return line;
}

/**
 * Left-gutter rail glyph for a phase at `i` within a parallel group of `size`.
 * A group is a topological layer with >1 phase (they run concurrently); the
 * bracket (┌ ├ └) visually fans them out from the preceding layer. Single-phase
 * layers get a blank gutter so the column stays quiet.
 */
function railGlyph(i: number, size: number): string {
	if (size <= 1) return " ";
	if (i === 0) return "┌";
	if (i === size - 1) return "└";
	return "├";
}

/** Nested-flow display window: <=12 rows are all shown; beyond that only a
 *  5/5 window around the focus child (first running, else the last child).
 *  The window applies at EVERY nesting level (taskflow-m3a). */
export const FLOW_CHILDREN_ALL = 12;
const FLOW_CHILD_SIDE = 5;
const FLOW_CHILD_MAX_ROWS = FLOW_CHILD_SIDE * 2 + 1;

function flowChildLines(snapshot: FlowChildSnapshot[], theme: Theme, indent = 6): string[] {
	if (snapshot.length === 0) return [];
	const running = snapshot.findIndex((c) => c.status === "running");
	const focus = running >= 0 ? running : snapshot.length - 1;
	let start = 0;
	let end = snapshot.length;
	if (snapshot.length > FLOW_CHILDREN_ALL) {
		start = Math.max(0, focus - FLOW_CHILD_SIDE);
		end = Math.min(snapshot.length, start + FLOW_CHILD_MAX_ROWS);
	}
	const rows = snapshot.slice(start, end);
	const idWidth = Math.max(...rows.map((c) => c.id.length));
	const pad = " ".repeat(indent);
	const lines: string[] = [];
	if (start > 0) lines.push(`${pad}  ${theme.fg("dim", `… ${start} earlier`)}`);
	for (const child of rows) {
		const meta = flowChildMeta(child);
		const metaText = meta ? `  ${theme.fg("dim", meta)}` : "";
		const detail = child.liveText ? `  ${theme.fg("dim", "↳ ")}${theme.fg("muted", child.liveText)}` : "";
		lines.push(
			`${pad}${icon(child.status, theme)} ${theme.fg("text", child.id.padEnd(idWidth))}${metaText}${detail}`,
		);
		// Recurse into LIVE flow children only: a terminal child stays collapsed
		// (6759789 behavior) and never expands its grandchildren.
		const terminal = child.status === "done" || child.status === "failed";
		if (!terminal && child.children && child.children.length > 0) {
			lines.push(...flowChildLines(child.children, theme, indent + 4));
		}
	}
	const later = snapshot.length - end;
	if (later > 0) lines.push(`${pad}  ${theme.fg("dim", `… ${later} later`)}`);
	return lines;
}

/** Progress block. `dense:true` is reserved for the manually expanded result;
 *  the default collapses terminal `flow` phases to one summary row. */
export function renderProgress(state: RunState, theme: Theme, dense = false): string {
	const phases = state.def.phases;
	const idW = Math.max(...phases.map((p) => p.id.length), 2);
	const typeW = Math.max(...phases.map((p) => (p.type ?? "agent").length), 4);
	const defIndex = new Map(phases.map((p, i) => [p.id, i]));

	// Render in topological order: each layer is a set of phases that can run
	// concurrently; later layers depend on earlier ones. This makes the DAG's
	// flow legible top-to-bottom without drawing a full graph.
	const layers = topoLayers(phases);
	const rendered = new Set<string>();

	// DAG-ordered phase list for the header's iteration-metrics selection.
	const orderedPhases: Phase[] = [];
	for (const layer of layers) {
		orderedPhases.push(...[...layer].sort((a, b) => (defIndex.get(a.id) ?? 0) - (defIndex.get(b.id) ?? 0)));
	}

	let text = headerLine(state, theme, orderedPhases);

	const renderRow = (phase: Phase, rail: string, prevLayerIds: Set<string>) => {
		const ps = state.phases[phase.id];
		const status = ps?.status ?? "pending";
		const id = phase.id.padEnd(idW);
		const type = (phase.type ?? "agent").padEnd(typeW);
		const flowTerminal = ps?.status === "done" || ps?.status === "failed";
		const collapsedFlow = !dense && phase.type === "flow" && !!ps?.childSnapshot && flowTerminal;
		const detail = collapsedFlow && ps ? flowSummaryDetail(state, ps) : phaseDetail(phase, ps, theme);

		// Annotate only "long" edges — dependencies that skip past the adjacent
		// layer. Edges into the immediately-preceding layer are implied by position
		// (and the rail), so showing them would just add noise.
		const longEdges = dependenciesOf(phase).filter((d) => !prevLayerIds.has(d));
		const dep = longEdges.length
			? theme.fg("dim", `  ↳ ${longEdges.join(", ")}`)
			: "";

		const gutter = rail === " " ? " " : theme.fg("borderMuted", rail);
		text +=
			`\n  ${gutter} ${icon(status, theme)} ` +
			theme.fg(status === "pending" ? "dim" : "text", id) +
			"  " +
			theme.fg("dim", type) +
			"  " +
			detail +
			dep;

		if (collapsedFlow && ps) {
			const tail = flowErrorTail(state, ps);
			if (tail) text += `\n        ${theme.fg("error", tail)}`;
			rendered.add(phase.id);
			return;
		}
		// Live activity sub-line (only while running, only if we have a message).
		// A flow phase already shows its children's live text in the nested rows;
		// repeating it on the parent wastes a line in the detached widget.
		if (status === "running" && ps?.liveText && !(phase.type === "flow" && ps.childSnapshot?.length)) {
			const indent = " ".repeat(2 + 2 + 2 + idW + 2);
			const msg = ps.liveText.replace(/\s+/g, " ").trim();
			const snip = msg.length > 88 ? `${msg.slice(0, 88)}…` : msg;
			text += `\n${indent}${theme.fg("dim", "› ")}${theme.fg("muted", snip)}`;
		}
		// Display-only nested rows for a flow phase. States without the additive
		// snapshot field render exactly as before.
		if (phase.type === "flow" && ps?.childSnapshot) {
			for (const line of flowChildLines(ps.childSnapshot, theme)) text += `\n${line}`;
		}
		rendered.add(phase.id);
	};

	let prevLayerIds = new Set<string>();
	for (const layer of layers) {
		const ordered = [...layer].sort((a, b) => (defIndex.get(a.id) ?? 0) - (defIndex.get(b.id) ?? 0));
		ordered.forEach((phase, i) => renderRow(phase, railGlyph(i, ordered.length), prevLayerIds));
		prevLayerIds = new Set(ordered.map((p) => p.id));
	}

	// Safety net: render any phase a malformed DAG left out of the layering.
	for (const phase of phases) {
		if (!rendered.has(phase.id)) renderRow(phase, " ", prevLayerIds);
	}

	return text;
}

export function renderRunResult(
	state: RunState,
	finalOutput: string,
	theme: Theme,
	expanded: boolean,
): Container | Text {
	if (!expanded) {
		let text = renderProgress(state, theme);
		text += `\n  ${theme.fg("dim", "Ctrl+O to expand")}`;
		return new Text(text, 0, 0);
	}

	const mdTheme = getMarkdownTheme();
	const container = new Container();
	container.addChild(new Text(renderProgress(state, theme, true), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", "─── Result ───"), 0, 0));
	if (finalOutput.trim()) {
		container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
	} else {
		container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
	}
	return container;
}
